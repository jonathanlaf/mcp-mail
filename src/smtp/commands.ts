import { isHostname, isPort, isSmtpTlsMode } from "../config/mail.ts";
import type { SmtpTlsMode } from "../config/mail.ts";
import { isImapCredential, smtpCredentialsFit } from "../config/security.ts";
import { emailAddressSchema } from "../message/format.ts";
import type { FormattedMessage } from "../message/format.ts";
import { CRLF, openSmtpSocket, SmtpConnection, SmtpDeadline } from "./transport.ts";
import type { ConnectSmtpSocket, Reply, SmtpSocket } from "./transport.ts";

const MAX_RECIPIENTS = 50;
const encoder = new TextEncoder();

export interface SmtpConfig {
  host: string;
  port: number;
  tls: SmtpTlsMode;
  username: string;
  password: string;
}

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
  connectSocket?: ConnectSmtpSocket,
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

  const deadline = new SmtpDeadline();
  let socket: SmtpSocket | undefined;
  let connection: SmtpConnection | undefined;
  let stage: SmtpStage = "connect";
  let acceptanceUnknown = false;
  try {
    socket = openSmtpSocket(host, port, tls, connectSocket);
    connection = new SmtpConnection(socket, deadline);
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
      connection = new SmtpConnection(socket, deadline);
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

async function hello(connection: SmtpConnection): Promise<string[]> {
  const reply = await connection.command("EHLO localhost");
  expect(reply, 250);
  // The first EHLO line is server identification, not an extension declaration.
  return reply.lines.slice(1);
}

async function authenticate(
  connection: SmtpConnection,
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
