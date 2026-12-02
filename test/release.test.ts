import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runRelease } from "../scripts/release.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

test("release CLI fails without an explicit mode", () => {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/release.ts"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Release failed: Choose either --dry-run or --publish/);
});

function fixture(t: TestContext, scenario?: string) {
  const state = join(root, ".wrangler");
  mkdirSync(state, { recursive: true });
  const project = mkdtempSync(join(state, "release-test-"));
  t.after(() => {
    assert.equal(dirname(resolve(project)), resolve(state));
    rmSync(project, { recursive: true, force: true });
  });
  copyFileSync(join(root, "wrangler.jsonc"), join(project, "wrangler.jsonc"));
  const wrangler = join(project, "node_modules", "wrangler", "bin", "wrangler.js");
  mkdirSync(dirname(wrangler), { recursive: true });
  copyFileSync(join(root, "test", "fixtures", "release-wrangler-double.mjs"), wrangler);
  writeFileSync(join(dirname(wrangler), "package.json"), '{"type":"module"}');
  const log = join(project, "commands.jsonl");
  writeFileSync(log, "");
  if (scenario === "open-tasks" || scenario === "closed-tasks" || scenario === "unreadable-tasks") {
    mkdirSync(join(project, "AGENTS"));
    const path = join(project, "AGENTS", "TASKS.md");
    if (scenario === "unreadable-tasks") mkdirSync(path);
    else writeFileSync(path, scenario === "open-tasks" ? "- [ ] Pending\n" : "- [x] Complete\n");
  }

  return (args: string[], env?: NodeJS.ProcessEnv) => {
    let error: unknown;
    try {
      runRelease(args, {
        SystemRoot: process.env.SystemRoot,
        CLOUDFLARE_ACCOUNT_ID: "2".repeat(32),
        CLOUDFLARE_WORKER_NAME: "example-worker",
        CLOUDFLARE_API_TOKEN: "test-fixture-token",
        RELEASE_SCENARIO: scenario,
        RELEASE_WRANGLER_LOG: log,
        ...env,
      }, project);
    } catch (cause) {
      error = cause;
    }
    const commands = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const temporaryState = join(project, ".wrangler");
    if (existsSync(temporaryState)) assert.deepEqual(readdirSync(temporaryState), []);
    return { error, commands };
  };
}

test("release dry run builds only a dummy version with no Cloudflare token", (t) => {
  const { error, commands } = fixture(t)(["--dry-run"]);
  assert.ifError(error);
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].args, ["versions", "upload", "--keep-vars", "--dry-run"]);
  assert.equal(commands[0].config.name, "mcp-mail-release-check");
  assert.equal(commands[0].config.account_id, "0".repeat(32));
  assert.equal(commands[0].hasToken, false);
});

test("release refuses a direct publish with open tasks before any Wrangler command", (t) => {
  const { error, commands } = fixture(t, "open-tasks")(["--publish"]);
  assert.ok(error instanceof Error);
  assert.match(error.message, /still has open tasks/);
  assert.deepEqual(commands, []);
});

test("release permits completed tasks and fails closed if the task list is unreadable", (t) => {
  const complete = fixture(t, "closed-tasks")(["--publish"]);
  assert.ifError(complete.error);
  assert.equal(complete.commands.at(-1).args[1], "deploy");
  const unreadable = fixture(t, "unreadable-tasks")(["--publish"]);
  assert.ok(unreadable.error instanceof Error);
  assert.deepEqual(unreadable.commands, []);
});

test("release uploads code with the active bindings and activates only that version", (t) => {
  const { error, commands } = fixture(t)(["--publish"]);
  assert.ifError(error);
  assert.deepEqual(commands.map(({ args }) => args.slice(0, 2)), [
    ["deployments", "status"], ["versions", "list"], ["versions", "view"], ["versions", "upload"],
    ["versions", "list"], ["deployments", "status"], ["versions", "deploy"],
  ]);
  const { config } = commands[3];
  assert.deepEqual(config.kv_namespaces, [{ binding: "CONFIG", id: "a".repeat(32) }]);
  assert.equal(config.vars.MAIL_CONFIG_KEY, `mail.json:${"b".repeat(64)}`);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.deepEqual(config.routes, []);
  assert.deepEqual(commands[3].args, ["versions", "upload", "--keep-vars"]);
  assert.deepEqual(commands[6].config, { name: "example-worker", account_id: "2".repeat(32) });
});

test("release refuses to move traffic if the deployed version or inheritance changed", async (t) => {
  const failureCases = [
    ["split", /100% of traffic/, false],
    ["staged", /newest Worker version .* is not active/, false],
    ["unpinned", /does not have a pinned mail configuration/, false],
    ["racing-upload", /changed during the upload/, true],
    ["changed-deployment", /changed during the upload/, true],
    ["wrong-worker", /did not upload to the selected Worker/, true],
  ] as const;
  for (const [scenario, pattern, uploads] of failureCases) {
    await t.test(scenario, (subtest) => {
      const { error, commands } = fixture(subtest, scenario)(["--publish"]);
      assert.ok(error instanceof Error);
      assert.match(error.message, pattern);
      assert.equal(commands.some(({ args }) => args[1] === "upload"), uploads);
      assert.equal(commands.some(({ args }) => args[1] === "deploy"), false);
    });
  }
});

test("ambiguous activation stops without retrying and reports the uploaded version", (t) => {
  const { error, commands } = fixture(t, "activation-failed")(["--publish"]);
  assert.ok(error instanceof Error);
  assert.match(error.message, /Could not confirm activation of version [a-f0-9-]+\. Check the active deployment before retrying/);
  assert.equal(commands.filter(({ args }) => args[1] === "deploy").length, 1);
});

test("release does not invoke Wrangler without one mode and a complete production identity", async (t) => {
  const invalid = [
    { args: [], env: {}, error: /Choose either/ },
    { args: ["--dry-run", "--publish"], env: {}, error: /Choose either/ },
    { args: ["--publish"], env: { CLOUDFLARE_WORKER_NAME: "not a worker" }, error: /CLOUDFLARE_WORKER_NAME/ },
    { args: ["--publish"], env: { CLOUDFLARE_ACCOUNT_ID: "" }, error: /CLOUDFLARE_ACCOUNT_ID/ },
    { args: ["--publish"], env: { CLOUDFLARE_API_TOKEN: "" }, error: /CLOUDFLARE_API_TOKEN/ },
  ];
  for (const [index, { args, env, error: pattern }] of invalid.entries()) {
    await t.test(`invalid release option ${index + 1}`, (subtest) => {
      const { error, commands } = fixture(subtest)(args, env);
      assert.ok(error instanceof Error);
      assert.match(error.message, pattern);
      assert.deepEqual(commands, []);
    });
  }
});
