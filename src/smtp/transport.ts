import { connect } from "cloudflare:sockets";
import type { SmtpTlsMode } from "../config/mail.ts";

export const CRLF = "\r\n";
const SESSION_TIMEOUT_MS = 20_000;
const MAX_REPLY_LINES = 64;
const MAX_REPLY_LINE = 2048;
const MAX_REPLY_BUFFER = MAX_REPLY_LINES * MAX_REPLY_LINE;
const encoder = new TextEncoder();

export interface SmtpSocket extends Pick<Socket, "opened" | "closed" | "readable" | "writable" | "close"> {
  startTls(options?: TlsOptions): SmtpSocket;
}

export type ConnectSmtpSocket = (address: SocketAddress, options: SocketOptions) => SmtpSocket;

export function openSmtpSocket(
  host: string, port: number, tls: SmtpTlsMode, connectSocket: ConnectSmtpSocket = connect,
): SmtpSocket {
  return connectSocket({ hostname: host, port }, {
    secureTransport: tls === "implicit" ? "on" : "starttls",
    allowHalfOpen: false,
  });
}

export interface Reply {
  code: number;
  lines: string[];
}

export class SmtpDeadline {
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

export class SmtpConnection {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #deadline: SmtpDeadline;
  readonly #decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  #buffer = "";

  constructor(socket: SmtpSocket, deadline: SmtpDeadline) {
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
