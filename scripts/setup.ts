#!/usr/bin/env node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { isMailEndpoint, MAIL_CONFIG_FILENAME, mailConfigKey } from "../src/config/mail.ts";
import { loadSettings, parseSetupOptions, readBaseConfig } from "./settings.ts";
import { activeMailKey, assertDeploymentTasksCleared, createWranglerRunner, selectNamespace, writeWranglerConfig } from "./wrangler.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const STATE = join(ROOT, ".wrangler");
const encoder = new TextEncoder();

function wranglerEnv(localEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN ?? localEnv.CLOUDFLARE_API_TOKEN ?? localEnv.CF_TOKEN,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? STATE,
    WRANGLER_LOG_SANITIZE: "true",
  };
  for (const secret of ["CF_TOKEN", "SETUP_IMAP_PASSWORD", "SETUP_MCP_TOKEN", "IMAP_PASSWORD", "MCP_BEARER_TOKEN", "MCP_AUTH_TOKEN",
    "SETUP_SMTP_USERNAME", "SETUP_SMTP_PASSWORD", "SMTP_USERNAME", "SMTP_PASSWORD"]) {
    delete env[secret];
  }
  // Keep Wrangler's usual OAuth config location when using wrangler login.
  if (!env.CLOUDFLARE_API_TOKEN && !process.env.XDG_CONFIG_HOME) delete env.XDG_CONFIG_HOME;
  return env;
}

async function main(): Promise<void> {
  const options = parseSetupOptions();
  const dryRun = options["dry-run"];
  const deployOnly = options["deploy-only"];
  if (!dryRun) assertDeploymentTasksCleared(ROOT);
  if (!existsSync(WRANGLER)) throw new Error("Run npm ci first to install Wrangler.");

  const base = readBaseConfig(join(ROOT, "wrangler.jsonc"));
  const envFile = join(ROOT, ".env");
  const localEnv = !dryRun && existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  const settings = loadSettings(ROOT, options, base, localEnv);

  // Wrangler's non-TTY custom-domain deployment may overwrite DNS records or
  // reassign a hostname without prompting. Keep its conflict confirmation.
  if (!dryRun && settings.domain && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error("Run custom-domain setup from an interactive terminal so Wrangler can ask before replacing an existing DNS record or Worker domain.");
  }

  mkdirSync(STATE, { recursive: true });
  const dir = mkdtempSync(join(STATE, "install-"));
  const wranglerPath = join(dir, "wrangler.json");
  const run = createWranglerRunner(ROOT, WRANGLER, wranglerPath, wranglerEnv(localEnv));

  try {
    // Each Worker version selects its own config. A failed deploy cannot point
    // the currently running Worker at a new host with its old credentials.
    const mail = encoder.encode(JSON.stringify(settings.mail));
    const mailKey = await mailConfigKey(mail.buffer);
    if (dryRun) {
      writeWranglerConfig(wranglerPath, ROOT, base, settings, { namespaceId: "0".repeat(32), key: mailKey });
      run(["deploy", "--dry-run", "--autoconfig=false"]);
      console.log("Configuration and Worker bundle validated; no Cloudflare resources changed.");
      return;
    }

    writeWranglerConfig(wranglerPath, ROOT, base, settings);
    const keepSecrets = deployOnly || options["skip-secrets"] === true;
    const namespaceId = selectNamespace(run, settings.namespace, keepSecrets);
    const key = keepSecrets ? activeMailKey(run, namespaceId) : mailKey;
    if (keepSecrets && !deployOnly) {
      const raw = run(["kv", "key", "get", key, "--namespace-id", namespaceId, "--remote"], true);
      if (await mailConfigKey(encoder.encode(raw).buffer) !== key) {
        throw new Error("The active KV config failed its integrity check. Run full setup to restore it from trusted local settings.");
      }
      const current: unknown = JSON.parse(raw);
      if (!isMailEndpoint(current) || current.imapHost !== settings.mail.imapHost || current.imapPort !== settings.mail.imapPort) {
        throw new Error("The IMAP host or port changed. Run setup without --skip-secrets to supply credentials for the new endpoint.");
      }
      if (current["smtpTls"] !== settings.mail.smtpTls || (settings.mail.smtpTls !== undefined &&
        (current["smtpHost"] !== settings.mail.smtpHost || current["smtpPort"] !== settings.mail.smtpPort))) {
        throw new Error("The SMTP endpoint or TLS mode changed. Run setup without --skip-secrets to apply the change.");
      }
    }

    writeWranglerConfig(wranglerPath, ROOT, base, settings, { namespaceId, key: deployOnly ? key : mailKey });
    if (!deployOnly) {
      const mailPath = join(dir, MAIL_CONFIG_FILENAME);
      writeFileSync(mailPath, mail);
      run(["kv", "key", "put", mailKey, "--namespace-id", namespaceId, "--remote", "--path", mailPath]);
    }

    const deployArgs = ["deploy", "--autoconfig=false"] as const;
    if (settings.secrets) {
      const path = join(dir, "secrets.json");
      writeFileSync(path, JSON.stringify(settings.secrets), { mode: 0o600, flag: "wx" });
      try {
        run([...deployArgs, "--secrets-file", path]);
      } finally {
        unlinkSync(path);
      }
    } else {
      run(deployArgs);
    }
    console.log(settings.domain ? `MCP endpoint: https://${settings.domain}/mcp` : "Use the workers.dev URL printed above and append /mcp.");
  } finally {
    const target = realpathSync(dir);
    if (dirname(target) === join(realpathSync(ROOT), ".wrangler")) {
      rmSync(target, { recursive: true, force: true });
    }
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : "Unexpected setup error.";
  console.error(`Setup failed: ${message}`);
  process.exitCode = 1;
}
