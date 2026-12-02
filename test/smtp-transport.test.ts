import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { formatMessage } from "../src/message/format.ts";
import type { SmtpConfig } from "../src/smtp/commands.ts";
import type { ConnectSmtpSocket, SmtpSocket } from "../src/smtp/transport.ts";

const connectorKey = Symbol.for("mcp-mail.test.smtp-connect");
const socketHooks = registerHooks({
  resolve(name, context, nextResolve) {
    if (name !== "cloudflare:sockets") return nextResolve(name, context);
    const source = "export const connect = (...args) => globalThis[Symbol.for('mcp-mail.test.smtp-connect')](...args);";
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  },
});
const { submitSmtp, SmtpSubmissionError } = await import("../src/smtp/commands.ts");
socketHooks.deregister();

const config: SmtpConfig = { host: "smtp.example.com", port: 465, tls: "implicit", username: "user", password: "password" };
const message = formatMessage({
  from: { address: "author@example.com" }, envelopeFrom: "bounces@example.com",
  to: [{ address: "to@example.net" }], bcc: [{ address: "blind@example.net" }], text: "Test message",
});
const auth = "250-example.com\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 10000000\r\n";
const queued = [auth, "235 Authenticated\r\n", "250\r\n", "251 Forwarded\r\n", "252 Accepted\r\n", "354 Send content\r\n", "250 Accepted\r\n"];

type Chunks = string | string[] | null | undefined;

class FakeSocket implements SmtpSocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly opened: Promise<{}>;
  readonly closed = Promise.resolve();
  readonly commands: string[] = [];
  closeCount = 0;
  startTlsHostname?: string;
  #replies: Chunks[];
  #tls?: SmtpSocket;
  #readerController?: ReadableStreamDefaultController<Uint8Array>;

  constructor({ greeting, replies = [], tls, opened = Promise.resolve({}) }: {
    greeting?: Chunks;
    replies?: Chunks[];
    tls?: SmtpSocket;
    opened?: Promise<{}>;
  } = {}) {
    this.#replies = [...replies];
    this.#tls = tls;
    this.opened = opened;
    this.readable = new ReadableStream({
      start: (controller) => {
        this.#readerController = controller;
        this.#enqueue(greeting);
      },
    });
    this.writable = new WritableStream({
      write: (bytes) => {
        const command = new TextDecoder().decode(bytes);
        this.commands.push(command);
        if (command !== "QUIT\r\n") this.#enqueue(this.#replies.shift());
      },
    });
  }

  async close(): Promise<void> {
    this.closeCount += 1;
    this.#readerController?.close();
    this.#readerController = undefined;
  }

  startTls({ expectedServerHostname }: { expectedServerHostname?: string } = {}): SmtpSocket {
    assert.equal(this.readable.locked, false);
    assert.equal(this.writable.locked, false);
    this.startTlsHostname = expectedServerHostname;
    if (!this.#tls) throw new Error("TLS failed (private detail)");
    void this.close();
    return this.#tls;
  }

  #enqueue(chunks: Chunks): void {
    if (chunks === null) {
      this.#readerController?.close();
      this.#readerController = undefined;
    } else if (chunks !== undefined) {
      for (const chunk of Array.isArray(chunks) ? chunks : [chunks]) {
        this.#readerController?.enqueue(new TextEncoder().encode(chunk));
      }
    }
  }
}

test("submits over implicit TLS, authenticates first, and sends Bcc only as an envelope recipient", async (t) => {
  const socket = new FakeSocket({ greeting: ["22", "0 server.example.com\r", "\n"], replies: queued });
  const connect: ConnectSmtpSocket = (address, options) => {
    assert.deepEqual(address, { hostname: "smtp.example.com", port: 465 });
    assert.deepEqual(options, { secureTransport: "on", allowHalfOpen: false });
    return socket;
  };
  Reflect.set(globalThis, connectorKey, connect);
  t.after(() => { Reflect.deleteProperty(globalThis, connectorKey); });
  assert.deepEqual(await submitSmtp(config, message), { status: "accepted_by_smtp", messageId: message.messageId });
  assert.deepEqual(socket.commands, [
    "EHLO localhost\r\n", `AUTH PLAIN ${btoa("\0user\0password")}\r\n`,
    "MAIL FROM:<bounces@example.com>\r\n", "RCPT TO:<to@example.net>\r\n", "RCPT TO:<blind@example.net>\r\n",
    "DATA\r\n", `${message.raw}.\r\n`, "QUIT\r\n",
  ]);
  assert.doesNotMatch(socket.commands[6]!, /Bcc:|blind@example\.net/);
  assert.equal(socket.closeCount, 1);
  assert.equal(socket.readable.locked, false);
  assert.equal(socket.writable.locked, false);
});

test("requires STARTTLS, reissues EHLO on the upgraded socket, and uses advertised LOGIN", async () => {
  const secure = new FakeSocket({ replies: [
    "250-server.example.com\r\n250 AUTH=LOGIN\r\n", "334 Username\r\n", "334 Password\r\n", "235 OK\r\n",
    ...queued.slice(2),
  ] });
  const plain = new FakeSocket({
    greeting: "220 Ready\r\n", tls: secure,
    replies: ["250-server.example.com\r\n250-AUTH PLAIN\r\n250 STARTTLS\r\n", "220 Upgrade\r\n"],
  });
  await submitSmtp({ ...config, port: 587, tls: "starttls" }, message, (address, options) => {
    assert.equal(address.port, 587);
    assert.equal(options.secureTransport, "starttls");
    return plain;
  });
  assert.equal(plain.startTlsHostname, config.host);
  assert.deepEqual(plain.commands, ["EHLO localhost\r\n", "STARTTLS\r\n"]);
  assert.deepEqual(secure.commands.slice(0, 4), ["EHLO localhost\r\n", "AUTH LOGIN\r\n", "dXNlcg==\r\n", "cGFzc3dvcmQ=\r\n"]);
  assert.equal(secure.closeCount, 1);
});

test("fails closed before auth if STARTTLS is unavailable, refused, malformed, or does not authenticate", async () => {
  for (const replies of [
    [auth],
    ["250-server.example.com\r\n250 STARTTLS\r\n", "454 TLS unavailable\r\n"],
    ["250-server.example.com\r\n250 STARTTLS\r\n", "220 Upgrade\r\n250 Unexpected plaintext\r\n"],
    ["250-server.example.com\r\n250 STARTTLS\r\n", "220 Upgrade\r\n"],
  ]) {
    const socket = new FakeSocket({ greeting: "220 Ready\r\n", replies });
    await assert.rejects(submitSmtp({ ...config, tls: "starttls" }, message, () => socket), (error) => {
      assert.ok(error instanceof SmtpSubmissionError);
      assert.equal(error.stage, "tls");
      assert.equal(error.status, "not_accepted_by_smtp");
      assert.doesNotMatch(error.message, /private detail|Unexpected plaintext/);
      return true;
    });
    assert.ok(socket.commands.every((command) => /^(EHLO |STARTTLS)/.test(command)));
    assert.equal(socket.closeCount, 1);
  }
});

test("does not treat the first EHLO line as a capability, and does not proceed on failed AUTH", async () => {
  for (const replies of [["250 AUTH PLAIN\r\n"], [auth, "535 private password text\r\n"]]) {
    const socket = new FakeSocket({ greeting: "220 Ready\r\n", replies });
    await assert.rejects(submitSmtp(config, message, () => socket), (error) => {
      assert.ok(error instanceof SmtpSubmissionError);
      assert.equal(error.stage, "auth");
      assert.doesNotMatch(error.message, /password|private/);
      return true;
    });
    assert.ok(!socket.commands.some((command) => command.startsWith("MAIL FROM:")));
  }
});

test("aborts without DATA when any recipient is rejected", async () => {
  const socket = new FakeSocket({ greeting: "220 Ready\r\n", replies: [...queued.slice(0, 4), "550 Private recipient detail\r\n"] });
  await assert.rejects(submitSmtp(config, message, () => socket), (error) => {
    assert.ok(error instanceof SmtpSubmissionError);
    assert.equal(error.stage, "recipient");
    assert.equal(error.status, "not_accepted_by_smtp");
    assert.equal(error.replyCode, 550);
    return true;
  });
  assert.equal(socket.commands.includes("DATA\r\n"), false);
});

test("distinguishes a final rejection from an unknown outcome and dot-stuffs data", async () => {
  for (const [reply, status, code] of [
    ["554 Queue rejected\r\n", "not_accepted_by_smtp", 554],
    [null, "smtp_acceptance_unknown", undefined],
    ["354 Unexpected continuation\r\n", "smtp_acceptance_unknown", 354],
  ] as const) {
    const socket = new FakeSocket({ greeting: "220 Ready\r\n", replies: [...queued.slice(0, 6), reply] });
    await assert.rejects(submitSmtp(config, { ...message, raw: "Header: value\r\n\r\n.line\r\n." }, () => socket), (error) => {
      assert.ok(error instanceof SmtpSubmissionError);
      assert.equal(error.stage, "message");
      assert.equal(error.status, status);
      assert.equal(error.replyCode, code);
      return true;
    });
    assert.equal(socket.commands[6], "Header: value\r\n\r\n..line\r\n..\r\n.\r\n");
  }
});

test("rejects oversized or malformed SMTP responses and always releases sockets", async () => {
  const manyLines = "220-continued\r\n".repeat(64);
  for (const greeting of ["421 Ready\r\n", "garbage\r\n", "220-ready\r\n250 Other\r\n", manyLines,
    "x".repeat(2049), "x".repeat(2049) + "\r\n", "x".repeat(131073)]) {
    const socket = new FakeSocket({ greeting });
    await assert.rejects(submitSmtp(config, message, () => socket), { stage: "greeting", status: "not_accepted_by_smtp" });
    assert.equal(socket.closeCount, 1);
    assert.equal(socket.writable.locked, false);
  }
});

test("rejects invalid configuration and non-sendable drafts or envelopes before connecting", async () => {
  const connect: ConnectSmtpSocket = () => { assert.fail("must not connect"); };
  for (const settings of [
    { ...config, host: "localhost" }, { ...config, port: 0 }, { ...config, tls: "off" as SmtpConfig["tls"] },
    { ...config, username: " " }, { ...config, password: "a\0b" }, { ...config, password: "x".repeat(370) },
  ]) await assert.rejects(submitSmtp(settings, message, connect), { stage: "configuration" });
  for (const invalid of [
    formatMessage({ from: { address: "author@example.com" }, bcc: [{ address: "blind@example.net" }] }, { draft: true }),
    { ...message, envelopeFrom: "not an envelope" }, { ...message, recipients: [] },
    { ...message, recipients: Array(51).fill("recipient@example.com") }, { ...message, recipients: ["not a mailbox"] },
  ]) await assert.rejects(submitSmtp(config, invalid, connect), { stage: "envelope" });
});

test("closes the socket once the session deadline expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const socket = new FakeSocket({ opened: new Promise(() => {}) });
  const pending = submitSmtp(config, message, () => socket);
  t.mock.timers.tick(20_000);
  await assert.rejects(pending, { stage: "connect", status: "not_accepted_by_smtp" });
  assert.equal(socket.closeCount, 1);
});
