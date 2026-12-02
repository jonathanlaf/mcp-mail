import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { mailConfigKey } from "../src/config/mail.ts";
import { loadSettings, readBaseConfig } from "../scripts/settings.ts";
import { activeMailKey, selectNamespace } from "../scripts/wrangler.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = join(root, ".wrangler");
const namespaceId = "a".repeat(32);
const activeKey = `mail.json:${"b".repeat(64)}`;
const testToken = "t".repeat(32);

function workspace(t: TestContext) {
  mkdirSync(scratch, { recursive: true });
  const path = mkdtempSync(join(scratch, "setup-test-"));
  t.after(() => {
    const target = realpathSync(path);
    assert.equal(dirname(target), join(realpathSync(root), ".wrangler"));
    rmSync(target, { force: true, recursive: true });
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

function createFixture(t: TestContext, config: typeof example & { customDomain?: string; smtp?: object } = example) {
  const path = workspace(t);
  writeFileSync(join(path, "wrangler.jsonc"), JSON.stringify(base));
  writeFileSync(join(path, ".env"), `SETUP_IMAP_PASSWORD=sample-password\nSETUP_MCP_TOKEN=${testToken}\n`);
  writeFileSync(join(path, "fixture.jsonc"), JSON.stringify(config));
  const logPath = join(path, "commands.jsonl");
  writeFileSync(logPath, "");
  function run(args: string[] = [], overrides: NodeJS.ProcessEnv = {}) {
    return spawnSync(process.execPath, [
      "--experimental-strip-types", "--import", new URL("./fixtures/setup-offline.mjs", import.meta.url).href,
      join(root, "scripts/setup.ts"), "--config", join(path, "fixture.jsonc"), ...args,
    ], {
      cwd: path,
      encoding: "utf8",
      env: {
        SystemRoot: process.env.SystemRoot,
        NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
        SETUP_FIXTURE: path,
        WRANGLER_DOUBLE_LOG: logPath,
        ...overrides,
      },
    });
  }
  function commands() {
    return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }
  return { path, run, commands };
}

test("SMTP TLS setup pins its endpoint but handles credentials as separate secrets", async (t) => {
  const smtp = { host: "smtp.example.com", port: 587, tls: "starttls", username: "smtp-user" };
  const { run, commands } = createFixture(t, { ...example, smtp });
  const rejected = run();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Supply SMTP credentials/);
  const tooLong = run([], { SETUP_SMTP_PASSWORD: "p".repeat(370) });
  assert.equal(tooLong.status, 1);
  assert.match(tooLong.stderr, /combined SMTP authentication limit/);
  const installed = run([], { SETUP_SMTP_PASSWORD: "smtp-secret" });
  assert.equal(installed.status, 0, installed.stderr);
  const [, put, deploy] = commands();
  assert.equal(put.mail.smtpHost, smtp.host);
  assert.equal(put.mail.smtpPort, smtp.port);
  assert.equal(put.mail.smtpTls, smtp.tls);
  assert.doesNotMatch(JSON.stringify(put.mail), /smtp-user|smtp-secret/);
  assert.deepEqual(deploy.secretKeys, ["IMAP_USERNAME", "IMAP_PASSWORD", "MCP_AUTH_TOKEN", "SMTP_USERNAME", "SMTP_PASSWORD"]);
  assert.equal(deploy.smtpPasswordWasPassedViaEnv, false);

  const oldMail = JSON.stringify({ ...put.mail, smtpPort: 465, smtpTls: "implicit" });
  const key = await mailConfigKey(new TextEncoder().encode(oldMail).buffer);
  const skipped = run(["--skip-secrets"], { WRANGLER_DOUBLE_ACTIVE_KEY: key, WRANGLER_DOUBLE_ACTIVE_CONFIG: oldMail });
  assert.equal(skipped.status, 1);
  assert.match(skipped.stderr, /SMTP endpoint or TLS mode changed/);
  assert.deepEqual(commands().at(-1).args.slice(0, 3), ["kv", "key", "get"]);
});

test("open project tasks block both local deploy modes before Wrangler, but allow dry-run", (t) => {
  const { path, run, commands } = createFixture(t);
  writeFileSync(join(path, "TASKS.md"), "- [x] Complete\n  - [ ] Still open\n");
  for (const args of [[], ["--deploy-only"]]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /still has open tasks/);
  }
  assert.deepEqual(commands(), []);
  assert.equal(run(["--dry-run"]).status, 0);
  assert.equal(commands().length, 1);
});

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
    [{ ...example, smtp: { host: "smtp.example.com", port: 25, tls: "off" } }, /smtp.tls/],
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
  const result = run(["--dry-run"]);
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
  assert.equal(existsSync(dirname(bundle.configPath)), false);
});

test("full setup writes endpoint config and supplies secrets separately", async (t) => {
  const { run, commands } = createFixture(t);
  const result = run([], { SETUP_IMAP_PASSWORD: "supplied-in-env" });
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
  assert.equal(existsSync(dirname(deploy.configPath)), false);
});

test("deploy-only preserves the active KV pin and never uploads settings or secrets", (t) => {
  const { run, commands } = createFixture(t);
  const result = run(["--deploy-only"]);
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
  assert.equal(existsSync(dirname(deploy.configPath)), false);
});

test("skip-secrets refuses a bad pin and noninteractive custom-domain setup stops before Cloudflare", (t) => {
  const skip = createFixture(t);
  const failure = skip.run(["--skip-secrets"]);
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /integrity check/);
  assert.deepEqual(skip.commands().at(-1).args.slice(0, 3), ["kv", "key", "get"]);
  const custom = createFixture(t, { ...example, customDomain: "mail.example.com" });
  const noninteractive = custom.run();
  assert.equal(noninteractive.status, 1);
  assert.match(noninteractive.stderr, /interactive terminal/);
  assert.deepEqual(custom.commands(), []);
});

test("skip-secrets retains credentials only for the pinned IMAP endpoint", async (t) => {
  const fixture = createFixture(t);
  function withPin(mail: object) {
    const raw = JSON.stringify(mail);
    return mailConfigKey(new TextEncoder().encode(raw).buffer).then((key) => ({
      WRANGLER_DOUBLE_ACTIVE_KEY: key,
      WRANGLER_DOUBLE_ACTIVE_CONFIG: raw,
    }));
  }
  const wrong = fixture.run(["--skip-secrets"], await withPin({ imapHost: "other.example.com", imapPort: 993 }));
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /IMAP host or port changed/);

  const correct = fixture.run(["--skip-secrets"], await withPin({ imapHost: "imap.example.com", imapPort: 993 }));
  assert.equal(correct.status, 0, correct.stderr);
  const [put, deploy] = fixture.commands().slice(-2);
  assert.deepEqual(put.args.slice(0, 3), ["kv", "key", "put"]);
  assert.deepEqual(deploy.args, ["deploy", "--autoconfig=false"]);
  assert.equal(deploy.secretKeys, undefined);
});

test("setup fails cleanly before deploying with invalid credentials or missing Wrangler", (t) => {
  const fixture = createFixture(t);
  for (const [overrides, message] of [
    [{ SETUP_IMAP_PASSWORD: "invalid\npassword" }, /Supply an IMAP password/],
    [{ SETUP_MCP_TOKEN: "short" }, /randomly generated base64url token/],
    [{ WRANGLER_DOUBLE_MISSING: "1" }, /Run npm ci first/],
  ] as const) {
    const result = fixture.run([], overrides);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
  assert.deepEqual(fixture.commands(), []);
});

test("failed Wrangler deploy still removes the temporary config and secrets", (t) => {
  const fixture = createFixture(t);
  const result = fixture.run([], { WRANGLER_DOUBLE_DEPLOY_FAILURE: "1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Wrangler deploy failed/);
  assert.equal(existsSync(dirname(fixture.commands().at(-1).configPath)), false);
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
