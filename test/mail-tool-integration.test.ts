import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import PostalMime from "postal-mime";
import { mailConfigKey } from "../src/config/mail.ts";
import { MAX_DOWNLOAD_ATTACHMENT_BYTES, MAX_RAW_MESSAGE_BYTES } from "../src/imap/commands.ts";
import { connections, resetSockets, writes } from "./fixtures/mail-sockets.ts";

Object.defineProperty(crypto.subtle, "timingSafeEqual", { value: timingSafeEqual });
const socketDouble = new URL("./fixtures/mail-sockets.ts", import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "cloudflare:sockets") return { url: socketDouble, shortCircuit: true };
  // cf-imap emits extensionless relative imports that Wrangler resolves in production.
  if (context.parentURL?.includes("/node_modules/cf-imap/dist/") && specifier.startsWith("./")) {
    return next(`${specifier}.js`, context);
  }
  return next(specifier, context);
} });
const { default: worker } = await import("../src/index.ts");

const encoder = new TextEncoder();
const token = "x".repeat(32);
const pinnedMail = { imapHost: "imap.example.com", imapPort: 993,
  smtpHost: "smtp.example.com", smtpPort: 465, smtpTls: "implicit" };
const from = { address: "alice@example.com" };
const to = [{ address: "bob@example.com" }];
const outgoing = { from, to, text: "Hello, Bob!" };

async function environment(settings: object = pinnedMail) {
  const bytes = encoder.encode(JSON.stringify(settings)).buffer;
  return {
    MCP_AUTH_TOKEN: token, IMAP_USERNAME: "imap-user", IMAP_PASSWORD: "imap-test-password",
    SMTP_USERNAME: "smtp-user", SMTP_PASSWORD: "smtp-test-password",
    MAIL_CONFIG_KEY: await mailConfigKey(bytes), CONFIG: { get: async () => bytes },
    MCP_AUTH_FAILURES: { limit: async () => ({ success: true }) },
  };
}

function request(method: string, params?: object, bearer = token) {
  return new Request("https://worker.example.com/mcp", {
    method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json",
      authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function rpc(method: string, params?: object, env?: Awaited<ReturnType<typeof environment>>) {
  const response = await worker.fetch(request(method, params), env ?? await environment());
  assert.equal(response.status, 200);
  if (response.headers.get("content-type")?.includes("application/json")) return (await response.json()).result;
  const line = (await response.text()).split("\n").find((part) => part.startsWith("data: "));
  assert.ok(line);
  return JSON.parse(line.slice(6)).result;
}

async function tool(name: string, args: object, env?: Awaited<ReturnType<typeof environment>>) {
  const result = await rpc("tools/call", { name, arguments: args }, env);
  return result.isError
    ? { error: result.content[0].text, ...(result.structuredContent ?? {}) }
    : JSON.parse(result.content[0].text);
}

function source(headers = "Reply-To: Support <reply@example.com>\r\n", subject = "Question") {
  return encoder.encode(`From: Jane <jane@example.com>\r\n${headers}Subject: ${subject}\r\n`
    + "Message-ID: <parent@example.com>\r\nReferences: <root@example.com>\r\nBcc: private@example.com\r\n"
    + "Content-Type: text/plain; charset=utf-8\r\n\r\nOriginal content\r\n");
}

function setup({ raw = source(), size = raw.length, rawTail = ` FLAGS (work UID 99) RFC822.SIZE ${size} UID 42)`,
  capabilities = "IMAP4rev1 MOVE UIDPLUS", failImap, rejectSmtp, failData = false, noMapping = false, noFlags = false,
  quotedRaw = false }: { raw?: Uint8Array; size?: number; rawTail?: string; capabilities?: string; failImap?: string;
    rejectSmtp?: string; failData?: boolean; noMapping?: boolean; noFlags?: boolean; quotedRaw?: boolean } = {}) {
  let appending = false;
  let data = false;
  resetSockets((line, send) => {
    if (appending) {
      if (line === "\r\n") appending = false;
      return;
    }
    const [tag, command] = /^([^ ]+) ([^\r\n]+)/.exec(line)?.slice(1) ?? [];
    const ok = (details = "done") => send(`${tag} OK ${details}\r\n`);
    assert.ok(command, "expected IMAP command");
    if (failImap && command.startsWith(failImap)) return send(`${tag} NO imap-test-password internal details\r\n`);
    if (command.startsWith("UID FETCH")) {
      assert.match(command, new RegExp(`BODY\\.PEEK\\[\\]<0\\.${MAX_RAW_MESSAGE_BYTES}>`));
      if (quotedRaw) send(`* 1 FETCH (BODY[]<0> "a\\\"b" RFC822.SIZE 3 UID 42)\r\n`);
      else if (rawTail) send(`* 2 FETCH (UID 12 FLAGS (\\Seen))\r\n* 1 FETCH (BODY[]<0> {${raw.length}}\r\n`, raw, `${rawTail}\r\n`);
      return ok();
    }
    if (command === "CAPABILITY") {
      send(`* CAPABILITY ${capabilities}\r\n`);
      return ok();
    }
    if (command.startsWith("SELECT")) return ok("[UIDVALIDITY 7] selected");
    if (command.startsWith("UID COPY")) return ok(noMapping ? "done" : "[COPYUID 7 42 10] transferred");
    if (command.startsWith("UID MOVE")) {
      if (!noMapping) send("* OK [COPYUID 7 42 10] transferred\r\n");
      return ok();
    }
    if (command.startsWith("UID STORE")) {
      send("* 2 FETCH (FLAGS (UID 42 \\Flagged) UID 9)\r\n");
      if (!noFlags) send(`* 1 FETCH (FLAGS (${command.includes("+FLAGS") ? "\\Seen" : ""}) UID 42)\r\n`);
      return ok();
    }
    if (command.startsWith("APPEND")) {
      appending = true;
      return send("+ send literal\r\n", `${tag} OK ${noMapping ? "done" : "[APPENDUID 7 43] saved"}\r\n`);
    }
    assert.match(command, /^(?:LOGIN|SELECT|EXAMINE|LOGOUT|CREATE|RENAME)\b/);
    return ok();
  }, (line, send) => {
    if (data) {
      data = false;
      if (failData) throw new Error("smtp-test-password uncertain write");
      return send("250 sent\r\n");
    }
    if (rejectSmtp && line.startsWith(rejectSmtp)) return send("550 smtp-test-password denied\r\n");
    if (line.startsWith("EHLO")) return send("250-fake smtp\r\n250 AUTH PLAIN\r\n");
    if (line.startsWith("DATA")) { data = true; return send("354 send body\r\n"); }
    assert.match(line, /^(?:AUTH PLAIN|MAIL FROM|RCPT TO|QUIT)\b/);
    return send("250 ok\r\n".replace(/^250/, line.startsWith("AUTH") ? "235" : "250"));
  }, "IMAP4rev1");
}

test("new tools list correct read-only hints and reject unauthorized requests without sockets", async () => {
  setup();
  const { tools } = await rpc("tools/list");
  const added = tools.slice(6);
  assert.deepEqual(added.map(({ name }) => name), ["copy_email", "move_email", "save_draft", "set_email_flags",
    "mark_deleted", "undelete_email", "get_raw_email", "download_attachment", "create_folder", "rename_folder",
    "delete_folder", "send_email", "reply_email", "forward_email"]);
  for (const { name, annotations } of added) {
    assert.equal(annotations?.readOnlyHint, ["get_raw_email", "download_attachment"].includes(name) ? true : undefined);
    const result = await worker.fetch(request("tools/call", { name, arguments: outgoing }, "wrong"), await environment());
    assert.equal(result.status, 401);
  }
  assert.deepEqual(connections, []);
});

test("UID copy and native move report IMAP acceptance and optional mappings", async () => {
  setup();
  const args = { uid: 42, uidValidity: 7, destination: "Archive" };
  for (const operation of ["copy", "move"]) {
    const result = await tool(`${operation}_email`, args);
    assert.equal(result.status, "accepted_by_imap");
    assert.deepEqual(result.mapping, { uidValidity: 7, sourceUIDs: "42", destUIDs: "10" });
    assert.ok(writes.some((line) => line.endsWith(`UID ${operation.toUpperCase()} 42 "Archive"\r\n`)));
  }
  setup({ noMapping: true, capabilities: "IMAP4rev2" });
  assert.equal((await tool("move_email", args)).mapping, null);
  setup({ capabilities: "IMAP4rev1" });
  assert.match((await tool("move_email", args)).error, /does not support UID MOVE/);
  assert.match((await tool("copy_email", { ...args, destination: "inBoX" })).error, /different from the source/);
  assert.match((await tool("copy_email", { ...args, uidValidity: 99 })).error, /UIDVALIDITY changed/);
  assert.ok(writes.every((line) => !/\b(?:EXPUNGE|COPY|MOVE|CLOSE)\b/.test(line)));
});

test("flag changes never expunge or replace unrelated flags, and drafts never open SMTP", async () => {
  setup();
  assert.deepEqual((await tool("set_email_flags", { uid: 42, flags: ["Seen", "Seen"], mode: "add" })).flags, ["Seen"]);
  assert.equal((await tool("mark_deleted", { uid: 42 })).status, "accepted_by_imap");
  assert.deepEqual((await tool("undelete_email", { uid: 42 })).flags, []);
  const draft = await tool("save_draft", { ...outgoing, folder: "Drafts", bcc: [{ address: "hidden@example.com" }] });
  assert.equal(draft.uid, 43);
  assert.equal(draft.uidValidity, 7);
  assert.equal(draft.status, "saved_as_draft");
  assert.ok(writes.some((line) => /APPEND "Drafts" \(\\Draft\)/.test(line)));
  assert.ok(writes.some((line) => line.includes("Bcc: hidden@example.com")));
  assert.ok(writes.some((line) => /UID STORE 42 \+FLAGS \(\\Seen\)/.test(line)));
  assert.ok(writes.some((line) => /UID STORE 42 \+FLAGS \(\\Deleted\)/.test(line)));
  assert.ok(writes.some((line) => /UID STORE 42 -FLAGS \(\\Deleted\)/.test(line)));
  assert.ok(writes.every((line) => !/\b(?:EXPUNGE|CLOSE)\b/.test(line)));
  assert.ok(connections.every(({ hostname }) => hostname === pinnedMail.imapHost));
  setup({ noMapping: true, noFlags: true });
  assert.equal((await tool("save_draft", { ...outgoing, folder: "Drafts" })).uid, undefined);
  assert.equal((await tool("set_email_flags", { uid: 42, flags: ["Draft"], mode: "remove" })).flags, null);
  assert.equal((await tool("undelete_email", { uid: 42 })).flags, null);
});

test("folders are quoted and encoded; deletion does not issue a racy STATUS/DELETE sequence", async () => {
  setup();
  for (const folder of ["iNbOx", "New", "New/child"]) assert.match((await tool("delete_folder", { folder })).error, /cannot/);
  assert.deepEqual(writes, []);
  assert.equal((await tool("create_folder", { folder: 'Caf\u00e9"\\' })).status, "created");
  assert.equal((await tool("rename_folder", { folder: "New", destination: "Archive" })).status, "renamed");
  assert.ok(writes.some((line) => line.includes('CREATE "Caf&AOk-\\"\\\\"')));
  assert.ok(writes.some((line) => line.includes('RENAME "New" "Archive"')));
  assert.match((await tool("create_folder", { folder: "INBOX" })).error, /reserved/);
  assert.match((await tool("rename_folder", { folder: "X", destination: "X" })).error, /different/);
  assert.match((await tool("rename_folder", { folder: "X", destination: "inbox" })).error, /reserved/);
  assert.ok(writes.every((line) => !/\bDELETE\b/.test(line)));
});

test("raw retrieval preserves bytes; attachments are indexed and size-capped before returning", async () => {
  const raw = new Uint8Array([...encoder.encode("Subject: Example\r\n\r\nBytes: "), 255, 128, 13, 10]);
  setup({ raw });
  const original = await tool("get_raw_email", { uid: 42 });
  assert.equal(original.contentBase64, Buffer.from(raw).toString("base64"));
  assert.equal(original.size, raw.length);
  assert.ok(writes.some((line) => line.includes('EXAMINE "INBOX"')));
  setup({ quotedRaw: true });
  assert.equal((await tool("get_raw_email", { uid: 42 })).contentBase64, "YSJi");
  setup({ raw: new Uint8Array(MAX_RAW_MESSAGE_BYTES), size: MAX_RAW_MESSAGE_BYTES + 1 });
  assert.match((await tool("get_raw_email", { uid: 42 })).error, /exceeds 2 MiB/);
  setup({ raw: new Uint8Array(MAX_RAW_MESSAGE_BYTES + 128 * 1024) });
  assert.match((await tool("get_raw_email", { uid: 42 })).error, /exceeds 2 MiB/);
  setup({ rawTail: "" });
  assert.match((await tool("get_raw_email", { uid: 42 })).error, /No message/);
  setup({ rawTail: " broken)" });
  assert.match((await tool("get_raw_email", { uid: 42 })).error, /IMAP operation failed/);
  setup({ size: raw.length + 1, raw });
  assert.match((await tool("get_raw_email", { uid: 42 })).error, /IMAP operation failed/);

  const attachment = (content: string) => encoder.encode("Content-Type: application/octet-stream\r\n"
    + "Content-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename=example.bin\r\n\r\n"
    + Buffer.from(content).toString("base64").match(/.{1,76}/g).join("\r\n") + "\r\n");
  setup({ raw: attachment("Hello") });
  assert.deepEqual((await tool("download_attachment", { uid: 42 })).attachments,
    [{ index: 0, filename: "example.bin", mimeType: "application/octet-stream", size: 5 }]);
  assert.equal((await tool("download_attachment", { uid: 42, attachmentIndex: 0 })).contentBase64, "SGVsbG8=");
  assert.match((await tool("download_attachment", { uid: 42, attachmentIndex: 1 })).error, /No attachment/);
  setup({ raw: attachment("x".repeat(MAX_DOWNLOAD_ATTACHMENT_BYTES + 1)) });
  assert.match((await tool("download_attachment", { uid: 42, attachmentIndex: 0 })).error, /exceeds 1 MiB/);
});

test("the HTTP tools send, reply using Reply-To or From, and forward inline", async () => {
  setup();
  const send = await tool("send_email", { ...outgoing, bcc: [{ address: "blind@example.com" }] });
  assert.equal(send.status, "accepted_by_smtp");
  assert.match(send.messageId, /@example\.com>$/);
  assert.ok(writes.includes("RCPT TO:<blind@example.com>\r\n"));
  assert.ok(writes.every((line) => !/^Bcc:/mi.test(line)));
  assert.deepEqual(connections, [{ hostname: pinnedMail.smtpHost, port: 465, secureTransport: "on" }]);

  for (const [headers, expected] of [[undefined, ["reply@example.com"]], ["", ["jane@example.com"]],
    ["Reply-To: one@example.com, two@example.com\r\n", ["one@example.com", "two@example.com"]]] as const) {
    setup({ raw: source(headers, "Re: Question") });
    assert.equal((await tool("reply_email", { uid: 42, from, text: "Response" })).status, "accepted_by_smtp");
    assert.deepEqual(writes.filter((line) => line.startsWith("RCPT TO")), expected.map((address) => `RCPT TO:<${address}>\r\n`));
    const data = writes.find((line) => line.startsWith("Date: "));
    const reply = await PostalMime.parse(data);
    assert.equal(reply.inReplyTo, "<parent@example.com>");
    assert.equal(reply.references, "<root@example.com> <parent@example.com>");
    assert.equal(reply.subject, "Re: Question");
  }
  setup();
  assert.equal((await tool("forward_email", { uid: 42, ...outgoing })).status, "accepted_by_smtp");
  const data = writes.find((line) => line.startsWith("Date: "));
  const forwarded = await PostalMime.parse(data);
  assert.equal(forwarded.subject, "Fwd: Question");
  assert.match(forwarded.text, /Hello, Bob![\s\S]+Original content/);
  assert.ok(!forwarded.text.includes("private@example.com"));
  assert.equal(forwarded.attachments.length, 0);
});

test("the authenticated HTTP parser accepts an attachment of the advertised maximum size", async () => {
  setup();
  const contentBase64 = Buffer.alloc(5 * 1024 * 1024).toString("base64");
  const draft = await tool("save_draft", { from, folder: "Drafts", attachments: [{ filename: "tests.bin", contentBase64 }] });
  assert.equal(draft.status, "saved_as_draft");
  assert.ok(writes.some((line) => line.length > 4 * 1024 * 1024));
});

test("validation and transport errors fail closed, and ambiguous submission returns its Message-ID", async () => {
  setup();
  for (const [name, args] of [["copy_email", { uid: 0, destination: "Archive" }], ["create_folder", { folder: "x\ny" }],
    ["set_email_flags", { uid: 42, mode: "replace", flags: ["Deleted"] }],
    ["send_email", { ...outgoing, subject: "x\ry" }], ["reply_email", { uid: 42, ...outgoing }]] as const) {
    assert.ok((await tool(name, args)).error);
  }
  const env = await environment();
  assert.match((await tool("send_email", outgoing, { ...env, SMTP_PASSWORD: "" })).error, /not configured/);
  assert.match((await tool("send_email", outgoing, { ...env, MAIL_CONFIG_KEY: `mail.json:${"0".repeat(64)}` })).error, /not configured/);
  assert.match((await tool("send_email", outgoing, await environment({ ...pinnedMail, smtpTls: undefined }))).error, /not configured/);
  assert.deepEqual(connections, []);
  assert.equal((await tool("send_email", { from })).stage, "envelope");
  const extra = Array.from({ length: 50 }, (_, index) => ({ address: `user${index}@example.com` }));
  assert.match((await tool("save_draft", { ...outgoing, folder: "Drafts", cc: extra })).error, /50 distinct recipients/);
  assert.deepEqual(connections, []);

  setup({ failImap: "UID COPY" });
  assert.deepEqual(await tool("copy_email", { uid: 42, destination: "Archive" }), { error: "Error: The IMAP operation failed." });
  assert.ok(writes.at(-1)?.includes("LOGOUT"));
  setup({ raw: source("Reply-To: one@example.com\r\nReply-To: two@example.com\r\n") });
  assert.match((await tool("reply_email", { uid: 42, from })).error, /supported reply addresses/);
  setup({ failImap: "UID FETCH" });
  assert.match((await tool("forward_email", { uid: 42, ...outgoing })).error, /IMAP operation failed/);
  assert.ok(connections.every(({ hostname }) => hostname === pinnedMail.imapHost));
  setup({ raw: encoder.encode("From: jane@example.com\r\n\r\nNo ID") });
  assert.equal((await tool("reply_email", { uid: 42, from })).status, "accepted_by_smtp");
  const data = writes.find((line) => line.startsWith("Date: "));
  const unthreaded = await PostalMime.parse(data);
  assert.equal(unthreaded.inReplyTo, undefined);
  assert.equal(unthreaded.references, undefined);

  setup({ rejectSmtp: "RCPT" });
  const rejected = await tool("send_email", outgoing);
  assert.equal(rejected.status, "not_accepted_by_smtp");
  assert.equal(rejected.replyCode, 550);
  assert.equal(rejected.stage, "recipient");
  assert.doesNotMatch(rejected.error, /smtp-test-password/);
  assert.ok(!writes.includes("DATA\r\n"));
  setup({ failData: true });
  const unknown = await tool("send_email", outgoing);
  assert.equal(unknown.status, "smtp_acceptance_unknown");
  assert.match(unknown.messageId, /@example\.com>$/);
  assert.ok(unknown.error.includes(unknown.messageId));
  assert.doesNotMatch(unknown.error, /smtp-test-password/);
});
