import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { isMailConfigKey } from "../src/config/mail.ts";
import { readBaseConfig } from "./settings.ts";
import { assertDeploymentTasksCleared, createWranglerRunner } from "./wrangler.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const versionId = z.guid();
const deploymentSchema = z.object({
  versions: z.tuple([z.object({ version_id: versionId, percentage: z.literal(100) })]),
});
const versionListSchema = z.array(z.object({ id: versionId })).min(1);
const bindingSchema = z.object({
  resources: z.object({ bindings: z.array(z.object({
    name: z.string().optional(), type: z.string(), namespace_id: z.string().optional(), text: z.string().optional(),
  })) }),
});
const uploadSchema = z.object({ type: z.literal("version-upload"), worker_name: z.string(), version_id: versionId });

type RunWrangler = ReturnType<typeof createWranglerRunner>;
type ActiveBinding = { namespaceId: string; key: string };

function parseOutput<T>(schema: z.ZodType<T>, output: string, message: string): T {
  try {
    return schema.parse(JSON.parse(output));
  } catch {
    throw new Error(message);
  }
}

function activeVersion(run: RunWrangler): string {
  const info = parseOutput(deploymentSchema, run(["deployments", "status", "--json"], true),
    "Expected a single active Worker version receiving 100% of traffic.");
  return info.versions[0].version_id;
}

function recentVersions(run: RunWrangler): string[] {
  return parseOutput(versionListSchema, run(["versions", "list", "--json"], true),
    "Expected a list of recent Worker versions.").map(({ id }) => id);
}

function activateRelease(
  run: RunWrangler,
  upload: (binding: ActiveBinding) => string,
): void {
  const active = activeVersion(run);
  const newest = recentVersions(run).at(-1);
  if (newest !== active) {
    throw new Error(`The newest Worker version (${newest}) is not active. Resolve the staged version before publishing another.`);
  }
  const { resources: { bindings } } = parseOutput(bindingSchema, run(["versions", "view", active, "--json"], true),
    "Expected bindings from the active Worker version.");
  const namespaceId = bindings.find(({ name, type }) => name === "CONFIG" && type === "kv_namespace")?.namespace_id;
  const key = bindings.find(({ name, type }) => name === "MAIL_CONFIG_KEY" && type === "plain_text")?.text;
  if (!namespaceId || !/^[a-f0-9]{32}$/i.test(namespaceId) || !isMailConfigKey(key)) {
    throw new Error("The active version does not have a pinned mail configuration.");
  }

  // Wrangler inherits secrets from the newest uploaded version, not the active
  // one. Do not switch traffic if another upload or deployment raced this one.
  const uploaded = upload({ namespaceId, key });
  const [previous, latest] = recentVersions(run).slice(-2);
  if (uploaded === active || previous !== active || latest !== uploaded || activeVersion(run) !== active) {
    throw new Error(`Worker versions changed during the upload. Version ${uploaded} was not activated.`);
  }
  try {
    run(["versions", "deploy", `${uploaded}@100%`, "--yes"]);
  } catch {
    throw new Error(`Could not confirm activation of version ${uploaded}. Check the active deployment before retrying.`);
  }
}

export function runRelease(argv: string[], env: NodeJS.ProcessEnv, root = ROOT): void {
  const { values } = parseArgs({
    args: argv,
    options: { "dry-run": { type: "boolean" }, publish: { type: "boolean" } },
  });
  const dryRun = values["dry-run"] === true;
  if (dryRun === (values.publish === true)) throw new Error("Choose either --dry-run or --publish.");
  if (!dryRun) assertDeploymentTasksCleared(root);
  const name = dryRun ? "mcp-mail-release-check" : env.CLOUDFLARE_WORKER_NAME;
  const accountId = dryRun ? "0".repeat(32) : env.CLOUDFLARE_ACCOUNT_ID;
  if (!name || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
    throw new Error("Set CLOUDFLARE_WORKER_NAME to the existing Worker name.");
  }
  if (!accountId || !/^[a-f0-9]{32}$/i.test(accountId)) throw new Error("Set CLOUDFLARE_ACCOUNT_ID to the existing account ID.");
  if (!dryRun && !env.CLOUDFLARE_API_TOKEN) throw new Error("Set the CLOUDFLARE_API_TOKEN environment secret.");

  const base = readBaseConfig(join(root, "wrangler.jsonc"));
  const state = join(root, ".wrangler");
  mkdirSync(state, { recursive: true });
  const dir = mkdtempSync(join(state, "release-"));
  const wrangler = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  const identityPath = join(dir, "worker.json");
  const uploadPath = join(dir, "upload.json");
  const outputPath = join(dir, "output.jsonl");
  const envPath = join(dir, "empty.env");
  const safeEnv: NodeJS.ProcessEnv = {
    ...env, WRANGLER_LOG_SANITIZE: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_OUTPUT_FILE_PATH: outputPath,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME ?? state,
  };
  if (dryRun) delete safeEnv.CLOUDFLARE_API_TOKEN;
  // The release environment selects the Worker explicitly; a Workers Builds
  // override must not cause uploads to target another Worker.
  delete safeEnv.WRANGLER_CI_OVERRIDE_NAME;
  const run = createWranglerRunner(root, wrangler, identityPath, safeEnv, envPath);
  const runUpload = createWranglerRunner(root, wrangler, uploadPath, safeEnv, envPath);

  try {
    // Do not let Wrangler fall back to an ignored local .env file.
    writeFileSync(envPath, "");
    // Identity only when deploying an uploaded version: no triggers, DNS,
    // subdomain, or non-versioned settings should be applied by this command.
    writeFileSync(identityPath, JSON.stringify({ name, account_id: accountId }));
    const upload = ({ namespaceId, key }: ActiveBinding) => {
      writeFileSync(uploadPath, JSON.stringify({
        ...base,
        main: relative(dir, resolve(root, base.main)),
        name,
        account_id: accountId,
        routes: [],
        workers_dev: false,
        preview_urls: false,
        vars: { ...base.vars, MAIL_CONFIG_KEY: key },
        kv_namespaces: [{ binding: "CONFIG", id: namespaceId }],
      }));
      const command = ["versions", "upload", "--keep-vars"] as const;
      if (dryRun) {
        runUpload([...command, "--dry-run"]);
        return "";
      }
      runUpload(command);
      const lines = readFileSync(outputPath, "utf8").trim().split("\n");
      const result = parseOutput(uploadSchema, lines.at(-1) ?? "", "Wrangler did not report a successful version upload.");
      if (result.worker_name !== name) throw new Error("Wrangler did not upload to the selected Worker.");
      return result.version_id;
    };

    if (dryRun) {
      upload({ namespaceId: "0".repeat(32), key: `mail.json:${"0".repeat(64)}` });
      console.log("Release bundle validated without changing Cloudflare resources.");
    } else {
      activateRelease(run, upload);
    }
  } finally {
    const target = realpathSync(dir);
    if (dirname(target) === join(realpathSync(root), ".wrangler")) {
      rmSync(target, { recursive: true, force: true });
    }
  }
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
  try {
    runRelease(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(`Release failed: ${error instanceof Error ? error.message : "Unexpected release error."}`);
    process.exitCode = 1;
  }
}
