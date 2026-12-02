import assert from "node:assert/strict";
import test from "node:test";
import PostalMime from "postal-mime";
import { formatMessage, MessageFormatError, messageIdSchema } from "../src/message/format.ts";

const from = { address: "author@example.com", name: "Auteur, José" };
const to = [{ address: "recipient@example.com" }];
const bcc = [{ address: "hidden@example.com", name: "Hidden" }];

test("keeps author, Sender, Reply-To, envelope sender, and message threading separate", () => {
  const message = formatMessage({
    from,
    sender: { address: "agent@example.net" },
    replyTo: { address: "replies@example.org" },
    envelopeFrom: "bounces@example.net",
    to,
    cc: [{ address: "recipient@EXAMPLE.COM" }, { address: "Recipient@example.com" }],
    bcc,
    subject: "Bonjour ☀️, " + "🌍".repeat(60),
    text: "Hello\nthere\rbye\r\nfin",
    inReplyTo: "<parent@example.org>",
    references: ["<root@example.org>", "<parent@example.org>"],
  });
  assert.equal(message.envelopeFrom, "bounces@example.net");
  assert.deepEqual(message.recipients, ["recipient@example.com", "Recipient@example.com", "hidden@example.com"]);
  assert.match(message.messageId, /^<[\da-f-]+@example\.com>$/);
  assert.ok(messageIdSchema.safeParse(message.messageId).success);
  assert.match(message.raw, /^Date: .+ \+0000\r\n/);
  assert.ok(message.raw.includes(`Message-ID: ${message.messageId}\r\n`));
  assert.match(message.raw, /From: =\?UTF-8\?B\?.+\?= <author@example\.com>\r\n/);
  assert.match(message.raw, /\r\nSender: agent@example\.net\r\n/);
  assert.match(message.raw, /\r\nReply-To: replies@example\.org\r\n/);
  assert.match(message.raw, /\r\nTo: recipient@example\.com\r\n/);
  assert.match(message.raw, /\r\nCc: recipient@EXAMPLE\.COM, Recipient@example\.com\r\n/);
  assert.match(message.raw, /\r\nIn-Reply-To: <parent@example\.org>\r\n/);
  assert.match(message.raw, /\r\nReferences: <root@example\.org> <parent@example\.org>\r\n/);
  assert.doesNotMatch(message.raw, /Bcc:|hidden@example\.com/);
  const [headers, body] = message.raw.split("\r\n\r\n");
  assert.equal(Buffer.from(body!, "base64").toString(), "Hello\r\nthere\r\nbye\r\nfin");
  const encodedSubject = /^Subject:([^\r\n]*(?:\r\n [^\r\n]+)*)/m.exec(headers!)?.[1] ?? "";
  const decoded = [...encodedSubject.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
    .map((match) => Buffer.from(match[1]!, "base64").toString())
    .join("");
  assert.equal(decoded, "Bonjour ☀️, " + "🌍".repeat(60));
  assert.ok(message.raw.split("\r\n").every((line) => line.length <= 78));
});

test("drafts keep Bcc for later editing; empty and HTML-only bodies have valid MIME", () => {
  const empty = formatMessage({ from });
  assert.equal(empty.envelopeFrom, from.address);
  assert.equal(empty.draft, false);
  assert.deepEqual(empty.recipients, []);
  assert.match(empty.raw, /Content-Type: text\/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n$/);

  const draft = formatMessage({ from, bcc, subject: "", html: "<p>Draft</p>" }, { draft: true });
  assert.equal(draft.draft, true);
  assert.deepEqual(draft.recipients, ["hidden@example.com"]);
  assert.match(draft.raw, /\r\nBcc: =\?UTF-8\?B\?.+ <hidden@example\.com>\r\n/);
  assert.match(draft.raw, /\r\nSubject:\r\n/);
  assert.match(draft.raw, /Content-Type: text\/html; charset=UTF-8/);
  assert.doesNotMatch(draft.raw, /multipart\/alternative/);
});

test("builds nested mixed and alternative MIME and preserves attachment bytes and names", async () => {
  const bytes = Buffer.from(Array.from({ length: 160 }, (_, i) => i));
  const message = formatMessage({
    from, to, text: "Plain", html: "<p>HTML</p>",
    attachments: [
      { filename: "report.bin", contentBase64: bytes.toString("base64") },
      { filename: "é.png", contentType: "image/png", contentBase64: "eA==" },
      { filename: "κόσμος🌍".repeat(8), contentType: "text/plain", contentBase64: "" },
    ],
  });
  const outer = /multipart\/mixed;\r\n boundary="([^"]+)"/.exec(message.raw)?.[1];
  const inner = /multipart\/alternative;\r\n boundary="([^"]+)"/.exec(message.raw)?.[1];
  assert.ok(outer && inner && outer !== inner);
  assert.ok(message.raw.endsWith(`--${outer}--\r\n`));
  const [alternative, report, image, unicode] = message.raw.split(`--${outer}\r\n`).slice(1);
  assert.ok(alternative!.includes(`--${inner}--\r\n`));
  assert.ok(alternative!.includes(Buffer.from("Plain").toString("base64")));
  assert.ok(alternative!.includes(Buffer.from("<p>HTML</p>").toString("base64")));
  assert.match(report!, /^Content-Type: application\/octet-stream/);
  assert.match(report!, /filename="report.bin"/);
  const reportData = report!.split("\r\n\r\n")[1]!;
  assert.deepEqual(Buffer.from(reportData, "base64"), bytes);
  assert.ok(reportData.split("\r\n").every((line) => line.length <= 76));
  assert.match(image!, /filename\*=UTF-8''%C3%A9%2E%70%6E%67/);
  const segments = [...unicode!.matchAll(/filename\*\d+\*=(?:UTF-8'')?([^;\r\n]+)/g)];
  assert.equal(decodeURIComponent(segments.map((segment) => segment[1]).join("")), "κόσμος🌍".repeat(8));

  // Drafts and replies also pass through the project's inbound MIME parser.
  const parsed = await PostalMime.parse(message.raw);
  assert.deepEqual(parsed.from, from);
  assert.equal(parsed.text?.trim(), "Plain");
  assert.equal(parsed.html?.trim(), "<p>HTML</p>");
  assert.deepEqual(parsed.attachments.map(({ filename }) => filename), ["report.bin", "é.png", "κόσμος🌍".repeat(8)]);
  assert.deepEqual(Buffer.from(parsed.attachments[0]!.content as ArrayBuffer), bytes);
});

test("rejects unsafe or unsupported header fields and invalid base64", () => {
  for (const input of [
    { from: { address: "élise@example.com" } },
    { from: { address: "name@example.com\n" } },
    { from: { address: "sender@example.com", name: "Line\rBreak" } },
    { from, subject: "bad\u0000subject" },
    { from, envelopeFrom: "Name <sender@example.com>" },
    { from, inReplyTo: "abc@example.com" },
    { from, references: ["<abc@example.com>\n"] },
    { from, attachments: [{ filename: "bad\nname", contentBase64: "" }] },
    { from, attachments: [{ filename: "a", contentType: "text/plain; next=x", contentBase64: "" }] },
    { from, attachments: [{ filename: "b", contentType: "message/rfc822", contentBase64: "YQ==" }] },
    ...["a", "#Q==", "YR==", "eHl=", "YQ==\r\n"].map((contentBase64) => ({ from, attachments: [{ filename: "c", contentBase64 }] })),
  ]) assert.throws(() => formatMessage(input), MessageFormatError);
});

test("enforces aggregate limits across separate fields", () => {
  const recipients = Array.from({ length: 50 }, (_, i) => ({ address: `recipient${i}@example.com` }));
  assert.throws(() => formatMessage({ from, to: recipients, bcc }), /50 distinct recipients/);
  const bytes = Buffer.alloc(3 * 1024 * 1024).toString("base64");
  const attachments = ["a.txt", "b.txt"].map((filename) => ({ filename, contentBase64: bytes }));
  assert.throws(() => formatMessage({ from, attachments }), /5 MiB in total/);
  assert.throws(() => formatMessage({ from, text: "x".repeat(256 * 1024 + 1) }), MessageFormatError);
});
