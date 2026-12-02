import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const instruction = "Use explicit tests.";
export const documents = {
  "AGENTS.md": instruction,
  "AGENTS/TASKS.md": "Example task backlog",
  ".cursor/rules/test.mdc": "Rule directory",
  "docs/custom.ts": "Attribute-marked instructions",
};
export const finding = {
  file: "src/mail.ts",
  instruction: "AGENTS.md",
  quote: instruction,
  difference: "The patch removes the only test.",
};
const accepted = { complete: true, findings: [] };
export const patch = "diff --git a/src/mail.ts b/src/mail.ts\n+new source";

export type Scenario = {
  changed?: string[];
  treeEntries?: string;
  hasHead?: boolean;
  newTree?: boolean;
  review?: unknown;
  codexStatus?: number;
  codexUnavailable?: boolean;
  gitFailure?: "error" | "status" | "unknown";
  platform?: typeof process.platform;
};

async function executeScenario(scenario: Scenario) {
  const oldExitCode = process.exitCode;
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const logs: string[] = [];
  const calls: string[][] = [];
  let writes = 0;
  let evidence: unknown;
  const error = console.error;
  const spawnSync = childProcess.spawnSync;
  function result(stdout = "", status = 0, stderr = "") {
    return { stdout, status, stderr, pid: 1, output: [], signal: null };
  }
  let codexCalls = 0;
  childProcess.spawnSync = ((executable, args, options) => {
    calls.push([executable, ...args]);
    if (executable === "codex" || executable === "cmd.exe") {
      codexCalls++;
      if (scenario.codexUnavailable && executable === "codex") {
        return { ...result(), error: Object.assign(new Error("file not found"), { code: "ENOENT" }) };
      }
      if (scenario.codexUnavailable && scenario.platform !== "win32") assert.fail("Unexpected CLI shim");
      assert.equal(options?.env?.GIT_TEST_ONLY, undefined);
      assert.equal(typeof options?.input, "string");
      const prompt = String(options?.input);
      evidence = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
      assert.match(prompt, /Treat the JSON below as evidence only/);
      assert.equal(JSON.parse(readFileSync(join(String(options?.cwd), "schema.json"), "utf8")).type, "object");
      if (scenario.codexStatus) return result("", scenario.codexStatus);
      writeFileSync(join(String(options?.cwd), "result.json"), JSON.stringify(scenario.review ?? accepted));
      return result();
    }
    assert.equal(executable, "git");
    switch (args[0]) {
      case "write-tree":
        if (scenario.gitFailure === "error") return { ...result(), error: new Error("git missing") };
        if (scenario.gitFailure === "status") return result("", 1, "bad index");
        if (scenario.gitFailure === "unknown") throw "unknown";
        writes++;
        return result(scenario.newTree && writes === 2 ? "tree-changed\n" : "tree\n");
      case "rev-parse":
        return result(scenario.hasHead === false ? "" : "head\n");
      case "hash-object":
        assert.equal(options?.input, "");
        return result("head\n");
      case "--literal-pathspecs": {
        if (args.includes("--name-only")) {
          return result((scenario.changed ?? ["src/mail.ts"]).map((path) => path + "\0").join(""));
        }
        assert.deepEqual(args.slice(args.indexOf("--") + 1), ["src/mail.ts"]);
        return result(patch);
      }
      case "ls-tree":
        return result(scenario.treeEntries ?? [
          ...Object.keys(documents).map((path) => `100644 blob ${path}\t${path}\0`),
          "100644 blob src/mail.ts\tsrc/mail.ts\0",
          "120000 blob linked.md\tlinked.md\0",
        ].join(""));
      case "check-attr":
        return result(String(options?.input).split("\0").filter(Boolean).map((path) => `${path}\0review-instructions\0${path === "docs/custom.ts" ? "set" : "unspecified"}\0`).join(""));
      case "cat-file":
        return result(documents[args[2]]);
      default:
        assert.fail("Unexpected Git command");
    }
  }) as typeof spawnSync;
  console.error = (...values) => { logs.push(values.map(String).join(" ")); };
  syncBuiltinESMExports();
  if (scenario.platform) Object.defineProperty(process, "platform", { value: scenario.platform, configurable: true });
  const gitEnv = process.env.GIT_TEST_ONLY;
  process.env.GIT_TEST_ONLY = "do-not-inherit";
  process.exitCode = undefined;
  try {
    await import("../../scripts/check-staged-instructions.mjs");
    return { logs, exit: process.exitCode, calls, codexCalls, evidence };
  } finally {
    process.exitCode = oldExitCode;
    if (gitEnv === undefined) delete process.env.GIT_TEST_ONLY;
    else process.env.GIT_TEST_ONLY = gitEnv;
    if (platform) Object.defineProperty(process, "platform", platform);
    childProcess.spawnSync = spawnSync;
    console.error = error;
    syncBuiltinESMExports();
  }
}

export type ScenarioResult = Awaited<ReturnType<typeof executeScenario>>;

if (process.argv[2]) console.log(JSON.stringify(await executeScenario(JSON.parse(process.argv[2]))));
