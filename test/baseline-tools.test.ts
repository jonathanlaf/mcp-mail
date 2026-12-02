import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { mailConfigKey } from "../src/config/mail.ts";

// Keep the real HTTP handler, tool schemas, config pin, and tool execution;
// only substitute the Cloudflare runtime primitive and remote IMAP client.
Object.defineProperty(crypto.subtle, "timingSafeEqual", { value: timingSafeEqual });
const imapDouble = new URL("./fixtures/imap-double.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cf-imap" || specifier === "cloudflare:sockets") return { url: imapDouble, shortCircuit: true };
    return next(specifier, context);
  },
});
const { default: worker } = await import("../src/index.ts");
const { reset, calls, email } = await import("./fixtures/imap-double.ts");

const token = "x".repeat(32);
const config = new TextEncoder().encode(JSON.stringify({ imapHost: "imap.example.com", imapPort: 993 })).buffer;
const key = await mailConfigKey(config);

function environment() {
  return {
    MCP_AUTH_TOKEN: token,
    MAIL_CONFIG_KEY: key,
    IMAP_USERNAME: "alice@example.com",
    IMAP_PASSWORD: "fake-password",
    CONFIG: {
      async get(requestedKey: string, type: string) {
        assert.equal(requestedKey, key);
        assert.equal(type, "arrayBuffer");
        return config;
      },
    },
    MCP_AUTH_FAILURES: { limit: async (_options: { key: string }) => ({ success: true }) },
  };
}

function request(method: string, params?: object, auth = token) {
  return new Request("https://worker.example.com/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${auth}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function rpc(method: string, params?: object, env = environment()) {
  const response = await worker.fetch(request(method, params), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Strict-Transport-Security"), "max-age=31536000");
  assert.equal(response.headers.get("Cache-Control"), "private, no-store, no-transform");
  if (response.headers.get("content-type")?.includes("application/json")) return response.json();
  const line = (await response.text()).split("\n").find((line) => line.startsWith("data: "));
  assert.ok(line, "MCP response did not contain an SSE data field");
  return JSON.parse(line.slice("data: ".length));
}

async function tool(name: string, args = {}, env = environment()) {
  const { result, error } = await rpc("tools/call", { name, arguments: args }, env);
  assert.equal(error, undefined);
  const [{ text, type }] = result.content;
  assert.equal(type, "text");
  return result.isError ? { error: text } : JSON.parse(text);
}

test("HTTP routing and bearer authorization", async () => {
  const env = environment();
  reset();
  const failureKeys: string[] = [];
  env.MCP_AUTH_FAILURES.limit = async ({ key }) => {
    failureKeys.push(key);
    return { success: failureKeys.length < 2 };
  };
  const plain = await worker.fetch(new Request("http://worker.example.com/mcp"), env);
  assert.equal(plain.status, 400);
  assert.equal(plain.headers.get("Cache-Control"), "no-store");
  assert.equal(plain.headers.get("WWW-Authenticate"), null);
  const health = await worker.fetch(new Request("https://worker.example.com/health"), env);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    name: "mcp-mail", version: "1.0.0", status: "ok", mcpEndpoint: "/mcp", transport: "Streamable HTTP",
  });
  assert.equal((await worker.fetch(new Request("https://worker.example.com/elsewhere"), env)).status, 404);
  const invalid = request("tools/list", undefined, "y".repeat(32));
  invalid.headers.set("CF-Connecting-IP", "192.0.2.1");
  const rejected = await worker.fetch(invalid, env);
  assert.equal(rejected.status, 401);
  assert.equal(rejected.headers.get("WWW-Authenticate"), 'Bearer realm="mcp"');
  assert.equal(rejected.headers.get("Cache-Control"), "private, no-store, no-transform");
  const limited = await worker.fetch(request("tools/list", undefined, "invalid"), env);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "60");
  assert.deepEqual(failureKeys, ["192.0.2.1", "unknown"]);
  const unconfigured = await worker.fetch(request("tools/list"), { ...env, MCP_AUTH_TOKEN: "" });
  assert.equal(unconfigured.status, 503);
  const unavailable = await worker.fetch(request("tools/list", undefined, "invalid"), {
    ...env,
    MCP_AUTH_FAILURES: { async limit() { throw new Error("internal exception"); } },
  });
  assert.equal(unavailable.status, 503);
  assert.equal(await unavailable.text(), "MCP service is unavailable.");
  assert.deepEqual(calls, []);
});

test("MCP tools/list preserves existing tool names and read-only annotations", async () => {
  const { result } = await rpc("tools/list");
  const baseline = ["list_emails", "search_emails", "read_email", "list_folders", "mailbox_status", "mark_email"];
  assert.deepEqual(
    result.tools.slice(0, baseline.length).map(({ name }) => name),
    baseline,
  );
  for (const name of baseline.slice(0, -1)) {
    assert.equal(result.tools.find((tool) => tool.name === name).annotations.readOnlyHint, true);
  }
  assert.equal(result.tools.find((tool) => tool.name === "mark_email").annotations?.readOnlyHint, undefined);
});

test("list_emails fetches bounded headers in newest-first order", async () => {
  reset({
    selectFolder: async () => ({ emails: 8 }),
    fetchEmails: async () => [email(7), email(8)],
  });
  const result = await tool("list_emails", { count: 2 });
  assert.equal(result.folder, "INBOX");
  assert.equal(result.total, 8);
  assert.deepEqual(result.emails.map(({ seq }) => seq), [8, 7]);
  assert.deepEqual(calls.slice(1), [
    ["connect"], ["selectFolder", "INBOX"], ["fetchEmails", { limit: [7, 8], fetchBody: false }], ["logout"],
  ]);
  reset();
  assert.deepEqual(await tool("list_emails"), { folder: "INBOX", total: 0, emails: [] });
});

test("unread and search queries group sequence ranges and bound round trips", async () => {
  reset({ selectFolder: async () => ({ emails: 25 }) });
  assert.deepEqual(await tool("list_emails", { unseenOnly: true }), { folder: "INBOX", total: 25, unseen: 0, emails: [] });
  const sequences = [1, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 24];
  reset({
    selectFolder: async () => ({ emails: 25 }),
    searchEmails: async () => sequences,
    fetchEmails: async ({ limit: [lo] }) => [email(lo)],
  });
  const unread = await tool("list_emails", { unseenOnly: true, count: 11 });
  assert.equal(unread.unseen, sequences.length);
  assert.equal(unread.rangesTruncated, true);
  assert.deepEqual(calls.find(([name]) => name === "searchEmails"), ["searchEmails", { seen: false }]);
  assert.equal(calls.filter(([name]) => name === "fetchEmails").length, 10);
  reset({
    searchEmails: async () => [4, 9, 8, 8],
    fetchEmails: async ({ limit: [lo, hi] }) => lo === hi ? [email(lo)] : [email(lo), email(hi)],
  });
  const search = await tool("search_emails", { folder: "Archive", since: "2026-01-01", from: "example.com", flagged: false });
  assert.equal(search.matches, 4);
  assert.equal(search.rangesTruncated, false);
  assert.deepEqual(search.emails.map(({ seq }) => seq), [9, 8, 4]);
  assert.deepEqual(calls.find(([name]) => name === "searchEmails"),
    ["searchEmails", { from: "example.com", since: new Date("2026-01-01"), flagged: false }]);
  reset();
  assert.deepEqual(await tool("search_emails", { seen: false }), { folder: "INBOX", matches: 0, emails: [] });
});

test("read_email prefers UID and omits oversized or extra attachment content", async () => {
  reset({
    fetchEmails: async () => [email(9), {
      ...email(2),
      body: { html: "<script>ignored</script><p>Hello&nbsp;&amp;&lt;&gt;&quot;&#39;</p>" + "x".repeat(21_000) },
      attachments: Array.from({ length: 21 }, (_, index) => ({
        filename: "x".repeat(260), mimeType: "x".repeat(130), isInline: false,
        size: index === 0 ? 102_401 : 3, contentBase64: "YWJj",
      })),
    }],
  });
  const read = await tool("read_email", { uid: 102, seq: 4, includeHtml: true, includeAttachments: true });
  assert.equal(read.uid, 102);
  assert.ok(read.body.startsWith('Hello &<>"\''));
  assert.equal(read.bodyTruncated, true);
  assert.equal(read.htmlTruncated, true);
  assert.equal(read.attachments.length, 20);
  assert.equal(read.attachments.filter((attachment) => "contentBase64" in attachment).length, 5);
  assert.equal(read.attachments[0].contentBase64, undefined);
  assert.match(read.attachmentsNote, /1 additional attachments omitted/);
  assert.deepEqual(calls.find(([name]) => name === "fetchEmails"),
    ["fetchEmails", { limit: [102, 102], useUid: true, fetchBody: true, byteLimit: 2 * 1024 * 1024 }]);

  reset({ fetchEmails: async () => [{ ...email(3), internalDate: new Date(NaN) }] });
  const sequence = await tool("read_email", { seq: 3 });
  assert.equal(sequence.body, "Message 3");
  assert.equal(sequence.html, undefined);
  assert.equal(sequence.date, null);
  assert.deepEqual(calls.find(([name]) => name === "fetchEmails"), ["fetchEmails", { limit: 3, fetchBody: true, byteLimit: 2 * 1024 * 1024 }]);
  reset();
  assert.deepEqual(await tool("read_email", { uid: 99 }), { error: "Error: No message found in INBOX (UID 99)." });
  reset({ fetchEmails: async () => [{ ...email(3), size: 3 * 1024 * 1024 }] });
  assert.match((await tool("read_email", { seq: 3 })).error, /exceeds 2 MiB/);
});

test("folder listing caps results and status returns the server counts", async () => {
  reset({
    getNamespaces: async () => ({ personal: [{ prefix: "personal/" }] }),
    getFolders: async () => Array.from({ length: 51 }, (_, index) => ({ name: `box-${index}` })),
    status: async () => ({ messages: 11, unseen: 4, uidnext: 32 }),
  });
  const folders = await tool("list_folders");
  assert.equal(folders.foldersTruncated, true);
  assert.equal(folders.folders.length, 50);
  assert.deepEqual(calls.find(([name]) => name === "getFolders"), ["getFolders", "personal/", "*"]);
  assert.deepEqual(await tool("mailbox_status", { folder: "Archive" }), {
    folder: "Archive", messages: 11, unseen: 4, uidnext: 32,
  });
  reset();
  assert.deepEqual(await tool("list_folders"), { folders: [] });
  reset({ getNamespaces: async () => ({ personal: [{ prefix: "bad\r\n" }] }) });
  assert.match((await tool("list_folders")).error, /invalid folder namespace/);
  assert.equal(calls.some(([name]) => name === "getFolders"), false);
});

test("mark_email uses UID flag additions and removals", async () => {
  reset({ storeFlags: async () => [{ flags: ["\\Seen"] }] });
  assert.deepEqual(await tool("mark_email", { uid: 102, seen: true, flagged: false }), {
    folder: "INBOX", uid: 102, flags: ["Seen"],
  });
  assert.deepEqual(calls.filter(([name]) => name === "storeFlags"), [
    ["storeFlags", "102", ["Seen"], "add", true], ["storeFlags", "102", ["Flagged"], "remove", true],
  ]);
  reset();
  assert.deepEqual(await tool("mark_email", { uid: 5, flagged: false }), { folder: "INBOX", uid: 5, flags: [] });
  reset({ selectFolder: async () => ({ uidValidity: 2 }) });
  assert.match((await tool("mark_email", { uid: 5, uidValidity: 1, flagged: false })).error, /UIDVALIDITY changed/);
  assert.ok(calls.every(([name]) => name !== "storeFlags"));
});

test("invalid input does not open IMAP, and IMAP failures are sanitized with logout attempted", async () => {
  reset();
  assert.match((await tool("search_emails")).error, /at least one search criterion/);
  assert.match((await tool("read_email")).error, /Provide uid/);
  assert.match((await tool("mark_email", { uid: 2 })).error, /Provide seen and\/or flagged/);
  for (const [name, args] of [
    ["list_emails", { count: 51 }], ["read_email", { uid: 0 }], ["mailbox_status", { folder: "bad\nfolder" }],
  ] as const) {
    const response = await rpc("tools/call", { name, arguments: args });
    assert.ok(response.error || response.result?.isError, `${name} should reject invalid arguments`);
  }
  assert.deepEqual(calls, []);

  reset({ status: async () => { throw new Error("secret diagnostic"); } });
  assert.deepEqual(await tool("mailbox_status"), { error: "Error: The IMAP operation failed." });
  assert.deepEqual(calls.at(-1), ["logout"]);
  reset({
    connect: async () => { throw new Error("secret diagnostic"); },
    logout: async () => { throw new Error("socket closed"); },
  });
  assert.deepEqual(await tool("mailbox_status"), { error: "Error: The IMAP operation failed." });
  assert.deepEqual(calls.slice(1), [["connect"], ["logout"]]);
});

test("untrusted or invalid pinned settings never reach IMAP", async () => {
  reset();
  const badJson = new TextEncoder().encode("{ bad").buffer;
  const badEndpoint = new TextEncoder().encode('{"imapHost":"https://imap.example.com","imapPort":993}').buffer;
  for (const env of [
    { ...environment(), IMAP_PASSWORD: "with\nnewline" },
    { ...environment(), MAIL_CONFIG_KEY: "bad" },
    { ...environment(), CONFIG: undefined },
    { ...environment(), CONFIG: { get: async () => null } },
    { ...environment(), CONFIG: { get: async () => badJson } },
    { ...environment(), MAIL_CONFIG_KEY: await mailConfigKey(badJson), CONFIG: { get: async () => badJson } },
    { ...environment(), MAIL_CONFIG_KEY: await mailConfigKey(badEndpoint), CONFIG: { get: async () => badEndpoint } },
  ]) {
    assert.match((await tool("mailbox_status", {}, env)).error, /configuration is missing or invalid/);
  }
  assert.deepEqual(calls, []);
});
