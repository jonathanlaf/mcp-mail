import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { Unstable_RawConfig } from "wrangler";
import { z } from "zod";
import { isMailConfigKey } from "../src/config/mail.ts";
import type { BaseConfig, SetupSettings } from "./settings.ts";

const CONFIG_BINDING = "CONFIG";
const CONFIG_KEY_VAR = "MAIL_CONFIG_KEY";
const namespaceListSchema = z.array(z.object({ title: z.string(), id: z.string() }));
const deploymentSchema = z.object({
  versions: z.array(z.object({ version_id: z.string().min(1), percentage: z.number() })),
});
const versionSchema = z.object({
  resources: z.object({
    bindings: z.array(z.object({
      type: z.string(),
      name: z.string().optional(),
      namespace_id: z.string().optional(),
      text: z.string().optional(),
    })),
  }),
});

type WranglerArgs = readonly [command: string, ...args: string[]];

interface WranglerRunner {
  (args: WranglerArgs): void;
  (args: WranglerArgs, capture: true): string;
}

interface MailBinding {
  namespaceId: string;
  key: string;
}

export function assertDeploymentTasksCleared(root: string): void {
  let tasks: string;
  try {
    tasks = readFileSync(join(root, "AGENTS", "TASKS.md"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (/^[ \t]*- \[ \][ \t]/m.test(tasks)) {
    throw new Error("AGENTS/TASKS.md still has open tasks. No deployment was attempted.");
  }
}

export function createWranglerRunner(
  root: string,
  executable: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
  envFile?: string,
): WranglerRunner {
  function run(args: WranglerArgs): void;
  function run(args: WranglerArgs, capture: true): string;
  function run(args: WranglerArgs, capture = false): string | void {
    const commandArgs = [executable, ...args, "--config", configPath];
    if (envFile) commandArgs.push("--env-file", envFile);
    const options = { cwd: root, env, encoding: "utf8" } as const;
    try {
      if (capture) return execFileSync(process.execPath, commandArgs, { ...options, stdio: ["ignore", "pipe", "inherit"] });
      execFileSync(process.execPath, commandArgs, { ...options, stdio: "inherit" });
    } catch {
      // Do not dump child-process input, environment, or output.
      const command = args[0] === "kv" ? args.slice(0, 3).join(" ") : args[0];
      throw new Error(`Wrangler ${command} failed; see the Wrangler error above.`);
    }
  }
  return run;
}

export function writeWranglerConfig(
  path: string,
  root: string,
  base: BaseConfig,
  { name, accountId, domain }: Pick<SetupSettings, "name" | "accountId" | "domain">,
  binding?: MailBinding,
): void {
  // Replace deployment-specific binding and account fields rather than inheriting them from local dev.
  const { account_id: _accountId, kv_namespaces: _namespaces, vars, ...baseFields } = base;
  const workerVars = binding ? { ...vars, [CONFIG_KEY_VAR]: binding.key } : vars;
  const config = {
    ...baseFields,
    main: relative(dirname(path), resolve(root, base.main)),
    name,
    ...(accountId ? { account_id: accountId } : {}),
    ...(binding ? { kv_namespaces: [{ binding: CONFIG_BINDING, id: binding.namespaceId }] } : {}),
    ...(workerVars ? { vars: workerVars } : {}),
    routes: domain ? [{ pattern: domain, custom_domain: true }] : [],
    workers_dev: !domain,
    preview_urls: false,
  } satisfies Unstable_RawConfig;
  writeFileSync(path, JSON.stringify(config, null, 2));
}

function readWranglerJson<Output>(schema: z.ZodType<Output>, output: string, message: string): Output {
  let data: unknown;
  try {
    data = JSON.parse(output);
  } catch {
    throw new Error(message);
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error(message);
  return parsed.data;
}

export function selectNamespace(run: WranglerRunner, title: string, mustExist: boolean): string {
  const find = () => {
    const namespaces = readWranglerJson(
      namespaceListSchema,
      run(["kv", "namespace", "list"], true),
      "Wrangler did not return a valid KV namespace list.",
    );
    const matches = namespaces.filter((entry) => entry.title === title);
    if (matches.length > 1) throw new Error(`Multiple KV namespaces are named "${title}". Choose a unique title.`);
    return matches[0]?.id;
  };
  let id = find();
  if (!id && mustExist) throw new Error(`KV namespace "${title}" is missing. Run setup first.`);
  if (!id) {
    try {
      run(["kv", "namespace", "create", title, "--update-config=false"], true);
    } catch (error) {
      // Another setup process may have created the namespace after our lookup.
      id = find();
      if (!id) throw error;
    }
    id ??= find();
  }
  if (!id || !/^[a-f0-9]{32}$/i.test(id)) throw new Error(`Could not resolve the ID of KV namespace "${title}".`);
  console.log(`Using KV namespace "${title}".`);
  return id;
}

export function activeMailKey(run: WranglerRunner, namespaceId: string): string {
  const { versions } = readWranglerJson(
    deploymentSchema,
    run(["deployments", "status", "--json"], true),
    "Wrangler did not return a valid deployment status.",
  );
  const [version] = versions;
  if (versions.length !== 1 || version?.percentage !== 100) {
    throw new Error("This Worker does not have one active version. Run full setup to deploy new settings and credentials.");
  }
  const { resources: { bindings } } = readWranglerJson(
    versionSchema,
    run(["versions", "view", version.version_id, "--json"], true),
    "Wrangler did not return valid bindings for the active Worker.",
  );
  const kv = bindings.find((binding) => binding.name === CONFIG_BINDING && binding.type === "kv_namespace");
  if (kv?.namespace_id !== namespaceId) {
    throw new Error("The configured KV namespace is not bound to the active Worker. Run full setup to change it.");
  }
  const key = bindings.find((binding) => binding.name === CONFIG_KEY_VAR && binding.type === "plain_text")?.text;
  if (!isMailConfigKey(key)) {
    throw new Error("The active Worker has no pinned mail config. Run full setup to migrate it.");
  }
  return key;
}
