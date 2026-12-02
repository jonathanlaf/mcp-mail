import { connect } from "cloudflare:sockets";
import { isHostname, isPort, isSmtpTlsMode } from "../config.ts";
import type { SmtpTlsMode } from "../config.ts";
import { emailAddressSchema } from "../message/format.ts";
import type { FormattedMessage } from "../message/format.ts";
import { isImapCredential, smtpCredentialsFit } from "../security.ts";

const CRLF = "\r\n";
const SESSION_TIMEOUT_MS = 20_000;
const MAX_REPLY_LINES = 64;
const MAX_REPLY_LINE = 2048;
const MAX_REPLY_BUFFER = MAX_REPLY_LINES * MAX_REPLY_LINE;
const MAX_RECIPIENTS = 50;
const encoder = new TextEncoder();

export type { SmtpTlsMode } from "../config.ts";

export interface SmtpConfig {
  host: string;
  port: number;
  tls: SmtpTlsMode;
  username: string;
  password: string;
}

export interface SmtpSocket extends Pick<Socket, "opened" | "closed" | "readable" | "writable" | "close"> {
  startTls(options?: TlsOptions): SmtpSocket;
}

export type ConnectSmtpSocket = (address: SocketAddress, options: SocketOptions) => SmtpSocket;

export type SmtpFailureStatus = "not_accepted_by_smtp" | "smtp_acceptance_unknown";
export type SmtpStage = "configuration" | "envelope" | "connect" | "greeting" | "tls" | "auth" | "mail" | "recipient" | "data" | "message";

export class SmtpSubmissionError extends Error {
  readonly status: SmtpFailureStatus;
  readonly stage: SmtpStage;
  readonly replyCode: number | undefined;

  constructor(status: SmtpFailureStatus, stage: SmtpStage, replyCode?: number) {
    super(status === "smtp_acceptance_unknown"
      ? "SMTP acceptance is unknown. Check for the message before retrying."
      : `SMTP did not accept the message (${stage}).`);
    this.status = status;
    this.stage = stage;
    this.replyCode = replyCode;
  }
}

export interface SmtpReceipt {
  status: "accepted_by_smtp";
  messageId: string;
}

interface Reply {
  code: number;
  lines: string[];
}

class UnexpectedReply extends Error {
  readonly code: number;

  constructor(code: number) {
    super("Unexpected SMTP reply.");
    this.code = code;
  }
}

/** Submit one message over mandatory TLS. No message is sent if any RCPT is rejected. */
export async function submitSmtp(
  config: SmtpConfig,
  message: FormattedMessage,
  connectSocket: ConnectSmtpSocket = connect,
): Promise<SmtpReceipt> {
  const { host, port, tls, username, password } = config;
  if (!isHostname(host) || !isPort(port) || !isSmtpTlsMode(tls)
    || !isImapCredential(username) || !isImapCredential(password) || !smtpCredentialsFit(username, password)) {
    throw new SmtpSubmissionError("not_accepted_by_smtp", "configuration");
  }
  const plainAuth = encoder.encode(`\0${username}\0${password}`);
  if (message.draft || !emailAddressSchema.safeParse(message.envelopeFrom).success
    || !message.recipients.length || message.recipients.length > MAX_RECIPIENTS
    || message.recipients.some((address) => !emailAddressSchema.safeParse(address).success)) {
    throw new SmtpSubmissionError("not_accepted_by_smtp", "envelope");
  }

  const deadline = new Deadline();
  let socket: SmtpSocket | undefined;
  let connection: Connection | undefined;
  let stage: SmtpStage = "connect";
  let acceptanceUnknown = false;
  try {
    socket = connectSocket({ hostname: host, port }, {
      secureTransport: tls === "implicit" ? "on" : "starttls",
      allowHalfOpen: false,
    });
    connection = new Connection(socket, deadline);
    await deadline.waitFor(socket.opened);

    stage = "greeting";
    expect(await connection.readReply(), 220);
    let capabilities = await hello(connection);
    if (tls === "starttls") {
      stage = "tls";
      if (!capabilities.some((line) => /^STARTTLS(?:\s|$)/i.test(line))) {
        throw new Error("SMTP server does not advertise STARTTLS.");
      }
      expect(await connection.command("STARTTLS"), 220);
      connection.releaseForTls();
      socket = socket.startTls({ expectedServerHostname: host });
      connection = new Connection(socket, deadline);
      await deadline.waitFor(socket.opened);
      capabilities = await hello(connection);
    }

    stage = "auth";
    await authenticate(connection, capabilities, plainAuth, username, password);
    stage = "mail";
    expect(await connection.command(`MAIL FROM:<${message.envelopeFrom}>`), 250);
    stage = "recipient";
    for (const address of message.recipients) {
      expect(await connection.command(`RCPT TO:<${address}>`), 250, 251, 252);
    }
    stage = "data";
    expect(await connection.command("DATA"), 354);
    stage = "message";
    // A connection failure once the data transfer begins cannot establish
    // whether the server received and accepted the message terminator.
    const data = message.raw.replace(/^\./gm, "..");
    acceptanceUnknown = true;
    await connection.write(`${data}${data.endsWith(CRLF) ? "" : CRLF}.${CRLF}`);
    const result = await connection.readReply();
    acceptanceUnknown = result.code < 400;
    expect(result, 250);
    await connection.write(`QUIT${CRLF}`).catch(() => undefined);
    return { status: "accepted_by_smtp", messageId: message.messageId };
  } catch (error) {
    // Server replies, socket errors, and exception causes can contain credentials
    // or message data. Never propagate them to tool errors or log them.
    throw new SmtpSubmissionError(
      acceptanceUnknown ? "smtp_acceptance_unknown" : "not_accepted_by_smtp",
      stage,
      error instanceof UnexpectedReply ? error.code : undefined,
    );
  } finally {
    deadline.clear();
    connection?.release();
    if (socket) void socket.close().catch(() => undefined);
  }
}

function expect(reply: Reply, ...codes: number[]): void {
  if (!codes.includes(reply.code)) throw new UnexpectedReply(reply.code);
}

async function hello(connection: Connection): Promise<string[]> {
  const reply = await connection.command("EHLO localhost");
  expect(reply, 250);
  // The first EHLO line is server identification, not an extension declaration.
  return reply.lines.slice(1);
}

async function authenticate(
  connection: Connection,
  capabilities: readonly string[],
  plainAuth: Uint8Array,
  username: string,
  password: string,
): Promise<void> {
  const mechanisms = capabilities.flatMap((line) => /^AUTH(?:\s+|=)(.+)$/i.exec(line)?.[1]?.toUpperCase().trim().split(/\s+/) ?? []);
  if (mechanisms.includes("PLAIN")) {
    expect(await connection.command(`AUTH PLAIN ${encodeBase64(plainAuth)}`), 235);
  } else if (mechanisms.includes("LOGIN")) {
    expect(await connection.command("AUTH LOGIN"), 334);
    expect(await connection.command(encodeBase64(encoder.encode(username))), 334);
    expect(await connection.command(encodeBase64(encoder.encode(password))), 235);
  } else {
    throw new Error("SMTP server does not advertise a supported authentication mechanism.");
  }
}

function encodeBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

class Deadline {
  #timer: ReturnType<typeof setTimeout> | null = null;
  readonly #expired = new Promise<never>((_, reject) => {
    this.#timer = setTimeout(() => reject(new Error("SMTP session timed out.")), SESSION_TIMEOUT_MS);
  });

  waitFor<T>(operation: Promise<T>): Promise<T> {
    return Promise.race([operation, this.#expired]);
  }

  clear(): void {
    clearTimeout(this.#timer);
  }
}

class Connection {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #deadline: Deadline;
  readonly #decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  #buffer = "";

  constructor(socket: SmtpSocket, deadline: Deadline) {
    void socket.closed.catch(() => undefined);
    this.#reader = socket.readable.getReader();
    this.#writer = socket.writable.getWriter();
    this.#deadline = deadline;
  }

  releaseForTls(): void {
    if (this.#buffer.length) throw new Error("Unexpected SMTP data after STARTTLS acceptance.");
    this.release();
  }

  release(): void {
    this.#reader.releaseLock();
    this.#writer.releaseLock();
  }

  async write(value: string): Promise<void> {
    await this.#deadline.waitFor(this.#writer.write(encoder.encode(value)));
  }

  async command(command: string): Promise<Reply> {
    await this.write(command + CRLF);
    return this.readReply();
  }

  async readReply(): Promise<Reply> {
    const lines: string[] = [];
    let code: number | undefined;
    for (let count = 0; count < MAX_REPLY_LINES; count += 1) {
      const line = await this.#readLine();
      const reply = /^([2-5]\d{2})(?:([ -])(.*))?$/.exec(line);
      if (!reply) throw new Error("Invalid SMTP reply.");
      const lineCode = Number(reply[1]);
      code ??= lineCode;
      if (lineCode !== code) throw new Error("Inconsistent SMTP multiline reply.");
      lines.push(reply[3] ?? "");
      if (reply[2] !== "-") return { code, lines };
    }
    throw new Error("Too many SMTP reply lines.");
  }

  async #readLine(): Promise<string> {
    let separator = this.#buffer.indexOf(CRLF);
    while (separator < 0) {
      const pendingCr = this.#buffer.endsWith("\r") ? 1 : 0;
      if (this.#buffer.length - pendingCr > MAX_REPLY_LINE) throw new Error("SMTP reply line is too long.");
      const { done, value } = await this.#deadline.waitFor(this.#reader.read());
      if (done) throw new Error("SMTP server closed the connection.");
      if (value.byteLength + this.#buffer.length > MAX_REPLY_BUFFER) throw new Error("SMTP reply is too long.");
      this.#buffer += this.#decoder.decode(value);
      separator = this.#buffer.indexOf(CRLF);
    }
    if (separator > MAX_REPLY_LINE) throw new Error("SMTP reply line is too long.");
    const line = this.#buffer.slice(0, separator);
    this.#buffer = this.#buffer.slice(separator + CRLF.length);
    return line;
  }
}
