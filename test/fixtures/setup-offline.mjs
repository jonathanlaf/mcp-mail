import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Execute the real setup entrypoint and runner with fixture inputs only.
// Any unexpected child process fails before it can run.
const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = process.env.SETUP_FIXTURE;
const wrangler = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const fakeWrangler = fileURLToPath(new URL("./wrangler-double.mjs", import.meta.url));
const envFile = join(root, ".env");
const baseConfig = join(root, "wrangler.jsonc");
const tasksPath = join(root, "AGENTS", "TASKS.md");
const { existsSync, readFileSync } = fs;
const { execFileSync } = childProcess;

fs.existsSync = (path) => {
  if (path === envFile) return true;
  if (path === wrangler) return process.env.WRANGLER_DOUBLE_MISSING !== "1";
  return existsSync(path);
};
fs.readFileSync = (path, options) => {
  if (path === envFile) return readFileSync(join(fixture, ".env"), options);
  if (path === baseConfig) return readFileSync(join(fixture, "wrangler.jsonc"), options);
  if (path === tasksPath) return readFileSync(join(fixture, "TASKS.md"), options);
  return readFileSync(path, options);
};
childProcess.execFileSync = (executable, [script, ...args], options) => {
  assert.equal(executable, process.execPath);
  assert.equal(script, wrangler);
  return execFileSync(executable, [fakeWrangler, ...args], options);
};
syncBuiltinESMExports();
