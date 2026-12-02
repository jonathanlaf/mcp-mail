import { appendFileSync, readFileSync } from "node:fs";

const input = process.argv.slice(2);
const index = input.indexOf("--config");
const args = input.slice(0, index);
const configPath = input[index + 1];
const config = JSON.parse(readFileSync(configPath, "utf8"));
const record = { args, config, configPath };
const namespaceId = "a".repeat(32);
const key = process.env.WRANGLER_DOUBLE_ACTIVE_KEY ?? `mail.json:${"b".repeat(64)}`;

if (args[0] === "deploy") {
  const secretsIndex = args.indexOf("--secrets-file");
  if (secretsIndex !== -1) {
    record.secretKeys = Object.keys(JSON.parse(readFileSync(args[secretsIndex + 1], "utf8")));
    record.passwordWasPassedViaEnv = "SETUP_IMAP_PASSWORD" in process.env;
    record.smtpPasswordWasPassedViaEnv = "SETUP_SMTP_PASSWORD" in process.env;
    record.args = args.slice(0, secretsIndex);
  }
} else if (args[0] === "kv" && args[1] === "key" && args[2] === "put") {
  record.mail = JSON.parse(readFileSync(args[args.indexOf("--path") + 1], "utf8"));
} else if (args[0] === "kv" && args[1] === "key" && args[2] === "get") {
  // Avoid a trailing newline: setup hashes the bytes Wrangler returns.
  process.stdout.write(process.env.WRANGLER_DOUBLE_ACTIVE_CONFIG ?? "{}");
} else if (args[0] === "kv" && args[1] === "namespace" && args[2] === "list") {
  console.log(JSON.stringify([{ id: namespaceId, title: `${config.name}-config` }]));
} else if (args[0] === "deployments") {
  console.log(JSON.stringify({ versions: [{ version_id: "version-fixture", percentage: 100 }] }));
} else if (args[0] === "versions") {
  console.log(JSON.stringify({ resources: { bindings: [
    { type: "kv_namespace", name: "CONFIG", namespace_id: namespaceId },
    { type: "plain_text", name: "MAIL_CONFIG_KEY", text: key },
  ] } }));
} else {
  throw new Error(`Unexpected fake Wrangler command: ${args.slice(0, 3).join(" ")}`);
}
appendFileSync(process.env.WRANGLER_DOUBLE_LOG, JSON.stringify(record) + "\n");
if (args[0] === "deploy" && process.env.WRANGLER_DOUBLE_DEPLOY_FAILURE) process.exitCode = 4;
