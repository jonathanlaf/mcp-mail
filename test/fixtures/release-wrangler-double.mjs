import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const [active, uploaded, concurrent] = [
  "60c28de9-50c5-48fb-aece-62a1350eef7a",
  "508c9635-33b9-498a-929d-f27118ffb2ad",
  "396b3862-9750-4845-90d9-ba02efd42601",
];
const input = process.argv.slice(2);
const configIndex = input.indexOf("--config");
const args = input.slice(0, configIndex);
const config = JSON.parse(readFileSync(input[configIndex + 1], "utf8"));
const envIndex = input.indexOf("--env-file");
if (envIndex === -1 || readFileSync(input[envIndex + 1], "utf8") !== "") {
  throw new Error("Expected an explicitly empty Wrangler environment file.");
}
const log = process.env.RELEASE_WRANGLER_LOG;
const wasUploaded = readFileSync(log, "utf8").includes('"upload"');
const scenario = process.env.RELEASE_SCENARIO;
appendFileSync(log, JSON.stringify({ args, config, hasToken: Boolean(process.env.CLOUDFLARE_API_TOKEN) }) + "\n");

if (args[0] === "deployments" && args[1] === "status") {
  const id = wasUploaded && scenario === "changed-deployment" ? concurrent : active;
  const versions = [{ version_id: id, percentage: scenario === "split" ? 50 : 100 }];
  console.log(JSON.stringify({ versions }));
} else if (args[0] === "versions" && args[1] === "list") {
  const ids = wasUploaded
    ? (scenario === "racing-upload" ? [active, concurrent, uploaded] : [active, uploaded])
    : (scenario === "staged" ? [active, concurrent] : [active]);
  console.log(JSON.stringify(ids.map((id) => ({ id }))));
} else if (args[0] === "versions" && args[1] === "view") {
  const bindings = [
    { name: "CONFIG", type: "kv_namespace", namespace_id: "a".repeat(32) },
    { name: "MAIL_CONFIG_KEY", type: "plain_text", text: scenario === "unpinned" ? "mail.json" : `mail.json:${"b".repeat(64)}` },
  ];
  console.log(JSON.stringify({ resources: { bindings } }));
} else if (args[0] === "versions" && args[1] === "upload") {
  if (!args.includes("--dry-run")) {
    const worker = scenario === "wrong-worker" ? "other-worker" : config.name;
    writeFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify({ type: "version-upload", worker_name: worker, version_id: uploaded }) + "\n");
  }
} else if (scenario === "activation-failed" && args[0] === "versions" && args[1] === "deploy") {
  process.exitCode = 4;
} else if (args.join(" ") !== `versions deploy ${uploaded}@100% --yes`) {
  throw new Error(`Unexpected release command: ${args.join(" ")}`);
}
