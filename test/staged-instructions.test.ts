import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { documents, finding, patch } from "./fixtures/staged-instructions-runner.ts";
import type { Scenario, ScenarioResult } from "./fixtures/staged-instructions-runner.ts";

function run(scenario: Scenario): ScenarioResult {
  const scratch = tmpdir();
  const child = spawnSync(process.execPath, [
    "--experimental-strip-types",
    fileURLToPath(new URL("./fixtures/staged-instructions-runner.ts", import.meta.url)),
    JSON.stringify(scenario),
  ], {
    encoding: "utf8",
    env: { SystemRoot: process.env.SystemRoot, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE, TEMP: scratch, TMPDIR: scratch },
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test("staged instruction review scopes code patches and recognizes marked rule files", () => {
  const empty = run({ changed: ["docs/example.md"] });
  assert.equal(empty.exit, undefined);
  assert.equal(empty.codexCalls, 0);
  const onlyInstructions = run({ changed: ["AGENTS/TASKS.md", ".cursor/rules/test.mdc", "docs/custom.ts"] });
  assert.equal(onlyInstructions.codexCalls, 0);
  const good = run({ hasHead: false, changed: ["src/mail.ts", "AGENTS.md"] });
  assert.equal(good.exit, undefined);
  assert.match(good.logs.at(-1) ?? "", /instruction check/);
  assert.deepEqual(good.evidence, { instructions: documents, patch });
  assert.ok(good.calls.some(([, command]) => command === "hash-object"));
});

test("staged instruction review fails closed for missing instructions, malformed output, and changed indexes", () => {
  for (const [scenario, expected] of [
    [{ treeEntries: "" }, /No staged repository instructions/],
    [{ review: { complete: false, findings: [] } }, /complete review/],
    [{ review: { complete: true } }, /valid review/],
    [{ review: { complete: true, findings: [{ ...finding, quote: "invented" }] } }, /matching changed file/],
    [{ newTree: true }, /staged snapshot changed/],
    [{ codexStatus: 2 }, /exited with status 2/],
    [{ codexUnavailable: true, platform: "linux" }, /Could not run Codex CLI/],
    [{ gitFailure: "error" }, /git missing/],
    [{ gitFailure: "status" }, /git write-tree failed: bad index/],
    [{ gitFailure: "unknown" }, /Unexpected review error/],
  ] as const) {
    const result = run(scenario);
    assert.equal(result.exit, 1);
    assert.match(result.logs.at(-1) ?? "", expected);
  }
});

test("Windows shim fallback keeps the prompt in stdin and reports evidence-backed findings", () => {
  const result = run({ codexUnavailable: true, platform: "win32", review: { complete: true, findings: [finding] } });
  assert.equal(result.exit, 1);
  assert.equal(result.codexCalls, 2);
  assert.deepEqual(result.calls.find(([exe]) => exe === "cmd.exe")?.slice(0, 4), ["cmd.exe", "/d", "/c", "codex.cmd"]);
  assert.match(result.logs.at(-2) ?? "", /src\/mail\.ts: The patch removes the only test/);
  assert.match(result.logs.at(-1) ?? "", /Staged code conflicts/);
});
