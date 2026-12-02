import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mailConfigKey } from "../src/config.ts";
import { loadSettings, readBaseConfig } from "../scripts/settings.ts";
import { activeMailKey, selectNamespace } from "../scripts/wrangler.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = join(root, ".wrangler");
const namespaceId = "a".repeat(32);
const activeKey = `mail.json:${"b".repeat(64)}`;
const testToken = "t".repeat(32);

function workspace(t: Parameters<Parameters<typeof test>[1]>[0]) {
  mkdirSync(scratch, { recursive: true });
  const path = mkdtempSync(join(scratch, "setup-test-"));
  t.after(() => {
    assert.equal(dirname(resolve(path)), resolve(scratch));
    rmSync(path, { force: true, recursive: true });
  });
  return path;
}

const base = {
  name: "default-worker",
  main: "src/index.ts",
  vars: { EXISTING: "retain" },
  kv_namespaces: [{ binding: "CONFIG", id: "replace" }],
  account_id: "replace",
};

const example = {
  workerName: "fixture-worker",
  accountId: "c".repeat(32),
  imap: { host: "IMAP.Example.com", port: 993, username: "alice@example.com" },
  address: "public@example.com",
};

function createFixture(t: Parameters<Parameters<typeof test>[1]>[0], config = example) {
  const path = workspace(t);
  for (const filename of ["scripts/setup.ts", "scripts/settings.ts", "scripts/wrangler.ts", "src/config.ts", "src/security.ts"]) {
    const destination = join(path, filename);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(root, filename), destination);
  }
  const cli = join(path, "node_modules", "wrangler", "bin", "wrangler.js");
  mkdirSync(dirname(cli), { recursive: true });
  copyFileSync(join(root, "test", "fixtures", "wrangler-double.mjs"), cli);
  writeFileSync(join(path, "package.json"), '{"type":"module"}');
  // The fake CLI sits under node_modules, where Node does not inherit the enclosing package type.
  writeFileSync(join(dirname(cli), "package.json"), '{"type":"module"}');
  writeFileSync(join(path, "wrangler.jsonc"), JSON.stringify(base));
  writeFileSync(join(path, "fixture.jsonc"), JSON.stringify(config));
  const logPath = join(path, "commands.jsonl");
  writeFileSync(logPath, "");
  function run(...args: string[]) {
    return spawnSync(process.execPath, ["--experimental-strip-types", join(path, "scripts/setup.ts"), "--config", "fixture.jsonc", ...args], {
      cwd: path,
      encoding: "utf8",
      env: {
        SystemRoot: process.env.SystemRoot,
        XDG_CONFIG_HOME: join(path, ".wrangler"),
        SETUP_IMAP_PASSWORD: "sample-password",
        SETUP_MCP_TOKEN: testToken,
        WRANGLER_DOUBLE_LOG: logPath,
      },
    });
  }
  function commands() {
    return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }
  return { path, run, commands };
}

test("JSONC settings parse strictly and never require secrets in dry-run", (t) => {
  const path = workspace(t);
  const basePath = join(path, "wrangler.jsonc");
  const configPath = join(path, "config.jsonc");
  writeFileSync(basePath, `\uFEFF// comment\n${JSON.stringify(base)}`);
  assert.deepEqual(readBaseConfig(basePath), base);
  writeFileSync(configPath, JSON.stringify(example));
  const settings = loadSettings(path, { "dry-run": true }, base, {});
  assert.equal(settings.name, "fixture-worker");
  assert.equal(settings.namespace, "fixture-worker-config");
  assert.deepEqual(settings.mail, {
    imapHost: "imap.example.com", imapPort: 993, smtpHost: "", smtpPort: 0, address: "public@example.com",
  });
  assert.equal(settings.secrets, undefined);
  for (const [config, expected] of [
    [{ ...example, workerName: "INVALID" }, /DNS label/],
    [{ ...example, accountId: "bad" }, /32-character/],
    [{ ...example, customDomain: "https://mail.example.com" }, /bare hostname/],
    [{ ...example, namespace: "-bad" }, /start with a hyphen/],
    [{ ...example, imap: { ...example.imap, username: "bad\nname" } }, /cannot contain NUL or line breaks/],
    [{ ...example, imap: { ...example.imap, port: 0 } }, /integer/],
    [{ ...example, smtp: {} }, /smtp.host/],
    [{ ...example, address: "" }, /non-empty string/],
  ] as const) {
    writeFileSync(configPath, JSON.stringify(config));
    assert.throws(() => loadSettings(path, { "dry-run": true }, base, {}), expected);
  }
  writeFileSync(configPath, "{ malformed JSONC");
  assert.throws(() => loadSettings(path, { "dry-run": true }, base, {}), /Invalid JSONC/);
  writeFileSync(basePath, '{"name":"invalid as base because main is missing"}');
  assert.throws(() => readBaseConfig(basePath), /entry point/);
  assert.throws(() => loadSettings(join(path, "missing"), {}, base, {}), /Copy config.example/);
});

test("setup dry-run invokes only the Wrangler bundler and preserves the base config", (t) => {
  const { path, run, commands } = createFixture(t, { ...example, customDomain: "mail.example.com" });
  const result = run("--dry-run");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no Cloudflare resources changed/);
  const [bundle] = commands();
  assert.equal(commands().length, 1);
  assert.deepEqual(bundle.args, ["deploy", "--dry-run", "--autoconfig=false"]);
  assert.deepEqual(bundle.config.kv_namespaces, [{ binding: "CONFIG", id: "0".repeat(32) }]);
  assert.match(bundle.config.vars.MAIL_CONFIG_KEY, /^mail\.json:[a-f0-9]{64}$/);
  assert.equal(bundle.config.vars.EXISTING, "retain");
  assert.equal(bundle.config.workers_dev, false);
  assert.deepEqual(bundle.config.routes, [{ pattern: "mail.example.com", custom_domain: true }]);
  assert.equal(bundle.config.account_id, example.accountId);
  assert.deepEqual(JSON.parse(readFileSync(join(path, "wrangler.jsonc"), "utf8")), base);
  assert.deepEqual(readdirSync(join(path, ".wrangler")), []);
});

test("full setup writes endpoint config and supplies secrets separately", async (t) => {
  const { path, run, commands } = createFixture(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const [lookup, put, deploy] = commands();
  assert.deepEqual(lookup.args, ["kv", "namespace", "list"]);
  assert.deepEqual(put.args.slice(0, 3), ["kv", "key", "put"]);
  assert.deepEqual(put.mail, { imapHost: "imap.example.com", imapPort: 993, smtpHost: "", smtpPort: 0, address: "public@example.com" });
  assert.equal(put.args[3], await mailConfigKey(new TextEncoder().encode(JSON.stringify(put.mail)).buffer));
  assert.equal(deploy.config.vars.MAIL_CONFIG_KEY, put.args[3]);
  assert.deepEqual(deploy.config.kv_namespaces, [{ binding: "CONFIG", id: namespaceId }]);
  assert.deepEqual(deploy.secretKeys, ["IMAP_USERNAME", "IMAP_PASSWORD", "MCP_AUTH_TOKEN"]);
  assert.equal(deploy.passwordWasPassedViaEnv, false);
  assert.deepEqual(readdirSync(join(path, ".wrangler")), []);
});

test("deploy-only preserves the active KV pin and never uploads settings or secrets", (t) => {
  const { path, run, commands } = createFixture(t);
  const result = run("--deploy-only");
  assert.equal(result.status, 0, result.stderr);
  const recorded = commands();
  assert.deepEqual(recorded.map(({ args }) => args), [
    ["kv", "namespace", "list"],
    ["deployments", "status", "--json"],
    ["versions", "view", "version-fixture", "--json"],
    ["deploy", "--autoconfig=false"],
  ]);
  const deploy = recorded.at(-1);
  assert.equal(deploy.config.vars.MAIL_CONFIG_KEY, activeKey);
  assert.equal(deploy.secretKeys, undefined);
  assert.deepEqual(readdirSync(join(path, ".wrangler")), []);
});

test("skip-secrets refuses a bad pin and noninteractive custom-domain setup stops before Cloudflare", (t) => {
  const skip = createFixture(t);
  const failure = skip.run("--skip-secrets");
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /integrity check/);
  assert.deepEqual(skip.commands().at(-1).args.slice(0, 3), ["kv", "key", "get"]);
  const custom = createFixture(t, { ...example, customDomain: "mail.example.com" });
  const noninteractive = custom.run();
  assert.equal(noninteractive.status, 1);
  assert.match(noninteractive.stderr, /interactive terminal/);
  assert.deepEqual(custom.commands(), []);
});

test("Wrangler lookups handle namespace creation races and refuse ambiguous or unpinned targets", () => {
  const namespace = { id: namespaceId, title: "mail-config" };
  let lists = 0;
  const raced = (args: readonly string[]) => {
    if (args[2] === "create") throw new Error("already created");
    lists += 1;
    return JSON.stringify(lists === 1 ? [] : [namespace]);
  };
  assert.equal(selectNamespace(raced, "mail-config", false), namespaceId);
  assert.throws(() => selectNamespace(() => "[]", "mail-config", true), /missing/);
  assert.throws(() => selectNamespace(() => JSON.stringify([namespace, namespace]), "mail-config", true), /Multiple KV namespaces/);
  assert.throws(() => selectNamespace(() => "invalid JSON", "mail-config", false), /valid KV namespace list/);
  assert.throws(() => selectNamespace(() => JSON.stringify([{ ...namespace, id: "bad" }]), "mail-config", true), /resolve the ID/);
  assert.throws(() => activeMailKey(() => '{"versions":[]}', namespaceId), /one active version/);
  const version = (bindings: unknown[]) => (args: readonly string[]) => JSON.stringify(args[0] === "deployments"
    ? { versions: [{ version_id: "version-fixture", percentage: 100 }] }
    : { resources: { bindings } });
  assert.throws(() => activeMailKey(version([]), namespaceId), /not bound to the active Worker/);
  assert.throws(() => activeMailKey(version([{ name: "CONFIG", type: "kv_namespace", namespace_id: namespaceId }]), namespaceId), /no pinned mail config/);
});
