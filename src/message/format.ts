import { z } from "zod";

const CRLF = "\r\n";
const MAX_RECIPIENTS = 50;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_BODY_CHARS = 256 * 1024;
const MAX_HEADER_LINE = 78;
const encoder = new TextEncoder();
const HEADER_TEXT = /^[^\u0000-\u001f\u007f]*$/u;
const DOT_ATOM = "[A-Za-z0-9!#$%&'*+\\-/=?^_`{|}~]+(?:\\.[A-Za-z0-9!#$%&'*+\\-/=?^_`{|}~]+)*";
const DOMAIN = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+";
const ADDRESS = new RegExp(`^${DOT_ATOM}@${DOMAIN}$`);
const MESSAGE_ID = new RegExp(`^<${DOT_ATOM}@(?:${DOT_ATOM}|\\[[!-;=?-Z^-~]+\\])>$`);
const CONTENT_TYPE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;
const BASE64_CHARS = /^[A-Za-z0-9+/]*={0,2}$/;

export const emailAddressSchema = z.string().max(254).regex(ADDRESS, "Use an ASCII email address without a display name.")
  .refine((address) => address.indexOf("@") <= 64, "The email local part is too long.");
export const mailAddressSchema = z.strictObject({
  address: emailAddressSchema,
  name: z.string().min(1).max(120).regex(HEADER_TEXT).optional(),
});
export const messageIdSchema = z.string().max(320).regex(MESSAGE_ID, "Use a bracketed Message-ID, e.g. <id@example.com>.");

const MAX_ATTACHMENT_BASE64 = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;
const attachmentSchema = z.strictObject({
  filename: z.string().min(1).max(180).regex(HEADER_TEXT),
  contentType: z.string().max(127).regex(CONTENT_TYPE).optional(),
  contentBase64: z.string().max(MAX_ATTACHMENT_BASE64).refine(isBase64, "Use padded standard base64 without whitespace."),
});

export const messageFields = {
  from: mailAddressSchema,
  sender: mailAddressSchema.optional(),
  replyTo: mailAddressSchema.optional(),
  envelopeFrom: emailAddressSchema.optional(),
  to: z.array(mailAddressSchema).max(MAX_RECIPIENTS).optional(),
  cc: z.array(mailAddressSchema).max(MAX_RECIPIENTS).optional(),
  bcc: z.array(mailAddressSchema).max(MAX_RECIPIENTS).optional(),
  subject: z.string().max(512).regex(HEADER_TEXT).optional(),
  text: z.string().max(MAX_BODY_CHARS).optional(),
  html: z.string().max(MAX_BODY_CHARS).optional(),
  attachments: z.array(attachmentSchema).max(5).optional(),
  inReplyTo: messageIdSchema.optional(),
  references: z.array(messageIdSchema).max(50).optional(),
};

export const mailMessageSchema = z.strictObject(messageFields);
export type MessageInput = z.input<typeof mailMessageSchema>;

export interface FormattedMessage {
  messageId: string;
  envelopeFrom: string;
  recipients: string[];
  /** SMTP rejects draft messages: their Bcc header is private to the mailbox. */
  draft: boolean;
  /** RFC 5322 message, including a terminating CRLF; not SMTP dot-stuffed. */
  raw: string;
}

/** A locally generated validation error whose text is safe for MCP clients. */
export class MessageFormatError extends Error {}

export function formatMessage(input: MessageInput, { draft = false } = {}): FormattedMessage {
  const parsed = mailMessageSchema.safeParse(input);
  if (!parsed.success) throw new MessageFormatError("Invalid message fields.");
  const { from, sender, replyTo, envelopeFrom = from.address, to = [], cc = [], bcc = [], subject,
    text, html, attachments = [], inReplyTo, references = [] } = parsed.data;
  const recipients = uniqueRecipients([...to, ...cc, ...bcc]);
  if (recipients.length > MAX_RECIPIENTS) {
    throw new MessageFormatError(`At most ${MAX_RECIPIENTS} distinct recipients are allowed.`);
  }
  const attachmentBytes = attachments.reduce((sum, attachment) => sum + base64Bytes(attachment.contentBase64), 0);
  if (attachmentBytes > MAX_ATTACHMENT_BYTES) throw new MessageFormatError("Attachments exceed 5 MiB in total.");

  const domain = from.address.slice(from.address.lastIndexOf("@") + 1);
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  const headers = [
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    header("Message-ID", [messageId]),
    addressHeader("From", [from]),
    ...(sender ? [addressHeader("Sender", [sender])] : []),
    ...(replyTo ? [addressHeader("Reply-To", [replyTo])] : []),
    ...(to.length ? [addressHeader("To", to)] : []),
    ...(cc.length ? [addressHeader("Cc", cc)] : []),
    ...(draft && bcc.length ? [addressHeader("Bcc", bcc)] : []),
    ...(subject !== undefined ? [header("Subject", encodedWords(subject))] : []),
    ...(inReplyTo ? [header("In-Reply-To", [inReplyTo])] : []),
    ...(references.length ? [header("References", references)] : []),
    "MIME-Version: 1.0",
  ];

  let content = textPart("plain", text ?? "");
  if (html !== undefined) {
    const htmlPart = textPart("html", html);
    content = text === undefined ? htmlPart : multipart("alternative", [content, htmlPart]);
  }
  if (attachments.length) content = multipart("mixed", [content, ...attachments.map(attachmentPart)]);
  return { messageId, envelopeFrom, recipients, draft, raw: headers.join(CRLF) + CRLF + content };
}

function isBase64(value: string): boolean {
  // Reject non-canonical pad bits as well as invalid characters/padding lengths.
  return value.length % 4 === 0 && BASE64_CHARS.test(value)
    && (!value.endsWith("==") || /[AQgw]==$/.test(value))
    && (!value.endsWith("=") || value.endsWith("==") || /[AEIMQUYcgkosw048]=$/.test(value));
}

function base64Bytes(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return value.length / 4 * 3 - padding;
}

function uniqueRecipients(addresses: z.output<typeof mailAddressSchema>[]): string[] {
  const recipients = new Map<string, string>();
  for (const { address } of addresses) {
    const domainStart = address.lastIndexOf("@") + 1;
    // SMTP local parts may be case-sensitive; DNS domain names are not.
    const key = address.slice(0, domainStart) + address.slice(domainStart).toLowerCase();
    if (!recipients.has(key)) recipients.set(key, address);
  }
  return [...recipients.values()];
}

function header(name: string, tokens: readonly string[]): string {
  const lines: string[] = [];
  let line = `${name}:`;
  for (const token of tokens) {
    if (line.length + token.length + 1 > MAX_HEADER_LINE) {
      lines.push(line);
      line = ` ${token}`;
    } else {
      line += ` ${token}`;
    }
  }
  return [...lines, line].join(CRLF);
}

function addressHeader(name: string, addresses: z.output<typeof mailAddressSchema>[]): string {
  return header(name, addresses.flatMap(({ address, name: displayName }, index) => {
    const suffix = index + 1 < addresses.length ? "," : "";
    return displayName ? [...encodedWords(displayName), `<${address}>${suffix}`] : [`${address}${suffix}`];
  }));
}

function encodedWords(value: string): string[] {
  // 45 UTF-8 bytes make one encoded-word of at most 72 ASCII characters.
  const words: string[] = [];
  let bytes: number[] = [];
  for (const character of value) {
    const next = encoder.encode(character);
    if (bytes.length + next.length > 45) {
      words.push(`=?UTF-8?B?${encodeBase64(bytes)}?=`);
      bytes = [];
    }
    bytes.push(...next);
  }
  if (bytes.length) words.push(`=?UTF-8?B?${encodeBase64(bytes)}?=`);
  return words;
}

function encodeBase64(bytes: Uint8Array | number[]): string {
  const chunks: string[] = [];
  const input = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  for (let offset = 0; offset < input.length; offset += 8192) {
    chunks.push(String.fromCharCode(...input.subarray(offset, offset + 8192)));
  }
  return btoa(chunks.join(""));
}

function base64Lines(value: string): string {
  const lines: string[] = [];
  for (let offset = 0; offset < value.length; offset += 76) lines.push(value.slice(offset, offset + 76));
  return [...lines, ""].join(CRLF);
}

function textPart(kind: "plain" | "html", content: string): string {
  const normalized = content.replace(/\r\n|\r|\n/g, CRLF);
  return [`Content-Type: text/${kind}; charset=UTF-8`, "Content-Transfer-Encoding: base64", "",
    base64Lines(encodeBase64(encoder.encode(normalized)))].join(CRLF);
}

function attachmentPart({ filename, contentType = "application/octet-stream", contentBase64 }: z.output<typeof attachmentSchema>): string {
  // Keep MIME types that require structured transfer encodings (message/* and
  // multipart/*) opaque: attachment bytes always use base64 in this formatter.
  if (/^(?:message|multipart)\//i.test(contentType)) {
    throw new MessageFormatError("Use application/octet-stream for message or multipart attachments.");
  }
  const parameters = /^[A-Za-z0-9._ -]{1,60}$/.test(filename) ? [` filename="${filename}"`] : extendedFilename(filename);
  const disposition = ["Content-Disposition: attachment", ...parameters].join(`;${CRLF}`);
  return [`Content-Type: ${contentType}`, "Content-Transfer-Encoding: base64", disposition, "",
    base64Lines(contentBase64)].join(CRLF);
}

function extendedFilename(filename: string): string[] {
  const escaped = Array.from(encoder.encode(filename), (byte) => `%${byte.toString(16).padStart(2, "0").toUpperCase()}`);
  if (escaped.length <= 16) return [` filename*=UTF-8''${escaped.join("")}`];

  // RFC 2231 continuation sections keep longer Unicode filename parameters foldable.
  const parameters: string[] = [];
  for (let offset = 0; offset < escaped.length; offset += 16) {
    const index = offset / 16;
    const charset = index === 0 ? "UTF-8''" : "";
    parameters.push(` filename*${index}*=${charset}${escaped.slice(offset, offset + 16).join("")}`);
  }
  return parameters;
}

function multipart(kind: "mixed" | "alternative", parts: readonly string[]): string {
  // The underscore cannot appear in the base64-encoded body of any leaf part.
  const boundary = `mcp_${crypto.randomUUID()}`;
  const opening = `--${boundary}${CRLF}`;
  const closing = `--${boundary}--${CRLF}`;
  return `Content-Type: multipart/${kind};${CRLF} boundary="${boundary}"${CRLF}${CRLF}`
    + parts.map((part) => opening + part + CRLF).join("") + closing;
}
