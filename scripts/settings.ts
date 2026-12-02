import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parse } from "jsonc-parser";
import type { ParseError } from "jsonc-parser";
import { z } from "zod";
import { isHostname, isPort, isRecord, isSmtpTlsMode } from "../src/config/mail.ts";
import type { MailConfig } from "../src/config/mail.ts";
import { isBearerToken, isImapCredential, smtpCredentialsFit } from "../src/config/security.ts";
import type { MailSecrets } from "../src/config/security.ts";

const baseConfigSchema = z.looseObject({
  name: z.string().min(1),
  main: z.string().min(1),
  vars: z.record(z.string(), z.json()).optional(),
});

export type BaseConfig = z.output<typeof baseConfigSchema>;

export interface SetupSettings {
  name: string;
  accountId: string | undefined;
  domain: string | undefined;
  namespace: string;
  mail: MailConfig;
  secrets: MailSecrets | undefined;
}

export function parseSetupOptions() {
  return parseArgs({
    options: {
      config: { type: "string" },
      namespace: { type: "string" },
      yes: { type: "boolean" }, // Legacy flag; setup no longer prompts for credentials.
      "skip-secrets": { type: "boolean" },
      "deploy-only": { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
  }).values;
}

type SetupOptions = ReturnType<typeof parseSetupOptions>;

function readConfig(path: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const config: unknown = parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true });
  if (errors.length || !isRecord(config)) throw new Error(`Invalid JSONC in ${path}.`);
  return config;
}

export function readBaseConfig(path: string): BaseConfig {
  const result = baseConfigSchema.safeParse(readConfig(path));
  if (!result.success) throw new Error(`Expected a Worker name, entry point and optional vars object in ${path}.`);
  return result.data;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} must be a non-empty string.`);
  return value.trim();
}

function hostname(value: unknown, field: string): string {
  const host = optionalString(value, field);
  if (!isHostname(host)) throw new Error(`${field} must be a bare hostname (no scheme, port, path, or wildcard).`);
  return host.toLowerCase();
}

function port(value: unknown, field: string): number {
  if (!isPort(value)) throw new Error(`${field} must be an integer from 1 to 65535.`);
  return value;
}

export function loadSettings(
  root: string,
  options: SetupOptions,
  base: BaseConfig,
  localEnv: NodeJS.ProcessEnv,
): SetupSettings {
  const path = options.config
    ? resolve(root, options.config)
    : ["config.jsonc", "config.json"].map((file) => join(root, file)).find(existsSync);
  if (!path) throw new Error("Copy config.example.jsonc to config.jsonc and fill it in first.");

  const config = readConfig(path);
  const name = optionalString(config["workerName"], "workerName") ?? base.name;
  const accountId = optionalString(config["accountId"], "accountId");
  const domain = config["customDomain"] === undefined ? undefined : hostname(config["customDomain"], "customDomain");
  const namespace = optionalString(options.namespace ?? config["namespace"], "namespace") ?? `${name}-config`;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
    throw new Error("workerName must be a DNS label (lowercase letters, digits, and hyphens).");
  }
  if (accountId && !/^[a-f0-9]{32}$/i.test(accountId)) {
    throw new Error("accountId must be a 32-character Cloudflare account ID.");
  }
  // Wrangler takes the title as a positional argument.
  if (namespace.startsWith("-")) throw new Error("namespace must not start with a hyphen.");

  const imap = isRecord(config["imap"]) ? config["imap"] : undefined;
  const rawUsername = imap?.["username"];
  const username = optionalString(rawUsername, "imap.username");
  if (!username || !isImapCredential(rawUsername)) {
    throw new Error("imap.username is required and cannot contain NUL or line breaks.");
  }

  const smtp = isRecord(config["smtp"]) ? config["smtp"] : undefined;
  const smtpTls = smtp?.["tls"];
  if (smtpTls !== undefined && !isSmtpTlsMode(smtpTls)) {
    throw new Error('smtp.tls must be "implicit" or "starttls".');
  }
  const mail: MailConfig = {
    imapHost: hostname(imap?.["host"], "imap.host"),
    imapPort: port(imap?.["port"], "imap.port"),
    smtpHost: config["smtp"] === undefined ? "" : hostname(smtp?.["host"], "smtp.host"),
    smtpPort: config["smtp"] === undefined ? 0 : port(smtp?.["port"], "smtp.port"),
    ...(smtpTls === undefined ? {} : { smtpTls }),
    address: optionalString(config["address"], "address") ?? "",
  };

  let secrets: MailSecrets | undefined;
  if (!options["dry-run"] && !options["skip-secrets"] && !options["deploy-only"]) {
    const password = process.env.SETUP_IMAP_PASSWORD ?? imap?.["password"] ?? localEnv.SETUP_IMAP_PASSWORD ?? localEnv.IMAP_PASSWORD;
    const token = process.env.SETUP_MCP_TOKEN ?? config["mcpAuthToken"] ?? localEnv.SETUP_MCP_TOKEN ?? localEnv.MCP_BEARER_TOKEN;
    if (!isImapCredential(password)) {
      throw new Error("Supply an IMAP password without NUL or line breaks via imap.password or SETUP_IMAP_PASSWORD.");
    }
    if (!isBearerToken(token)) {
      throw new Error("Set mcpAuthToken or SETUP_MCP_TOKEN to a randomly generated base64url token (32–128 characters, no padding).");
    }
    secrets = { IMAP_USERNAME: username, IMAP_PASSWORD: password, MCP_AUTH_TOKEN: token };
    if (smtpTls !== undefined) {
      const smtpUsername = process.env.SETUP_SMTP_USERNAME ?? smtp?.["username"] ?? localEnv.SETUP_SMTP_USERNAME;
      const smtpPassword = process.env.SETUP_SMTP_PASSWORD ?? smtp?.["password"] ?? localEnv.SETUP_SMTP_PASSWORD;
      if (!isImapCredential(smtpUsername) || !isImapCredential(smtpPassword)) {
        throw new Error("Supply SMTP credentials without NUL or line breaks via smtp.username/smtp.password or SETUP_SMTP_USERNAME/SETUP_SMTP_PASSWORD.");
      }
      if (!smtpCredentialsFit(smtpUsername.trim(), smtpPassword)) {
        throw new Error("The SMTP username and password exceed the combined SMTP authentication limit.");
      }
      secrets.SMTP_USERNAME = smtpUsername.trim();
      secrets.SMTP_PASSWORD = smtpPassword;
    }
  }

  return { name, accountId, domain, namespace, mail, secrets };
}
