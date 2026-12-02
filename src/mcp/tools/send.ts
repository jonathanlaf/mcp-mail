import { z } from "zod";
import { addressParser } from "postal-mime";
import type { Email } from "postal-mime";
import { isHostname, isPort, isSmtpTlsMode } from "../../config/mail.ts";
import { htmlToText } from "../../message/preview.ts";
import type { Env } from "../../config/env.ts";
import { getMailConfig, MailConfigurationError } from "../../config/pinned-mail.ts";
import { emailAddressSchema, formatMessage, mailMessageSchema, messageFields, messageIdSchema } from "../../message/format.ts";
import type { MessageInput } from "../../message/format.ts";
import { readIncoming } from "../../message/incoming.ts";
import { isImapCredential } from "../../config/security.ts";
import { SmtpSubmissionError, submitSmtp } from "../../smtp/commands.ts";
import type { SmtpConfig } from "../../smtp/commands.ts";
import { folderField, uidField } from "./fields.ts";
import { translateMessageError } from "./manage.ts";
import { MailToolError } from "./register.ts";
import type { RegisterTool, RunImap } from "./register.ts";

const sourceFields = { folder: folderField, uid: uidField };
const senderFields = { from: messageFields.from, sender: messageFields.sender, replyTo: messageFields.replyTo,
  envelopeFrom: messageFields.envelopeFrom };
const MAX_INLINE_CHARS = 64 * 1024;
const SMTP_CONFIG_ERROR = "SMTP is not configured. Enable TLS and supply SMTP credentials during full setup.";

async function getSmtpConfig(env: Env): Promise<SmtpConfig> {
  const { SMTP_USERNAME: username, SMTP_PASSWORD: password } = env;
  if (!isImapCredential(username) || !isImapCredential(password)) throw new MailToolError(SMTP_CONFIG_ERROR);
  try {
    const { smtpHost, smtpPort, smtpTls } = await getMailConfig(env);
    if (isHostname(smtpHost) && isPort(smtpPort) && isSmtpTlsMode(smtpTls)) {
      return { host: smtpHost, port: smtpPort, tls: smtpTls, username: username.trim(), password };
    }
  } catch (error) {
    if (!(error instanceof MailConfigurationError)) throw error;
  }
  throw new MailToolError(SMTP_CONFIG_ERROR);
}

async function submit(config: SmtpConfig, input: MessageInput) {
  const message = formatMessage(input);
  try {
    return await submitSmtp(config, message);
  } catch (error) {
    if (!(error instanceof SmtpSubmissionError)) throw error;
    const details = { status: error.status, stage: error.stage, messageId: message.messageId,
      ...(error.replyCode === undefined ? {} : { replyCode: error.replyCode }) };
    throw new MailToolError(`${error.message} Message-ID: ${message.messageId}`, details);
  }
}

function replyAddresses(original: Email): { address: string }[] {
  const replyHeaders = original.headers.filter(({ key }) => key === "reply-to");
  const headers = replyHeaders.length ? replyHeaders : original.headers.filter(({ key }) => key === "from");
  const addresses = addressParser(headers[0]?.value ?? "", { flatten: true }).map(({ address }) => address);
  const parsed = z.array(emailAddressSchema).min(1).max(50).safeParse(addresses);
  if (headers.length !== 1 || !parsed.success) {
    throw new MailToolError("The original message does not identify supported reply addresses.");
  }
  return parsed.data.map((address) => ({ address }));
}

function safeSubject(subject: string | undefined, prefix: "Re" | "Fwd"): string {
  const original = (subject ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  const prefixed = original.slice(0, prefix.length + 1).toLowerCase() === `${prefix.toLowerCase()}:`;
  return (prefixed ? original : `${prefix}: ${original}`).slice(0, 512);
}

async function getOriginal(runImap: RunImap, folder: string, uid: number) {
  return runImap((imap) => readIncoming(imap, folder, uid));
}

export function registerSendingTools(register: RegisterTool, env: Env): void {
  register("send_email", {
    title: "Send email",
    description: "Submit a new message through the configured SMTP server. Acceptance by SMTP is not delivery confirmation.",
    inputSchema: mailMessageSchema,
    readOnly: false,
  }, async (input) => {
    try {
      return await submit(await getSmtpConfig(env), input);
    } catch (error) {
      translateMessageError(error);
    }
  });

  register("reply_email", {
    title: "Reply to email",
    description: "Reply to the original Reply-To addresses or From and preserve threading. Does not reply to other recipients.",
    inputSchema: z.strictObject({ ...sourceFields, ...senderFields, text: messageFields.text,
      html: messageFields.html, attachments: messageFields.attachments }),
    readOnly: false,
  }, async ({ uid, folder, ...reply }, runImap) => {
    try {
      const config = await getSmtpConfig(env);
      const original = await getOriginal(runImap, folder, uid);
      const to = replyAddresses(original);
      const parent = messageIdSchema.safeParse(original.messageId?.trim());
      const earlierParent = messageIdSchema.safeParse(original.inReplyTo?.trim());
      const history = original.references ? (original.references.match(/<[^<>]+>/g) ?? []) : earlierParent.success ? [earlierParent.data] : [];
      const previous = [...new Set(history)].filter((id) => id !== parent.data && messageIdSchema.safeParse(id).success);
      const references = previous.length > 49 ? previous.slice(0, 1).concat(previous.slice(-48)) : previous;
      if (parent.success) references.push(parent.data);
      return await submit(config, { ...reply, to, subject: safeSubject(original.subject, "Re"),
        inReplyTo: parent.data, references });
    } catch (error) {
      translateMessageError(error);
    }
  });

  register("forward_email", {
    title: "Forward email inline",
    description: "Forward a plain-text excerpt of an email by UID. Does not forward the original attachments or Bcc header.",
    inputSchema: z.strictObject({ ...sourceFields, ...senderFields, to: messageFields.to, cc: messageFields.cc,
      bcc: messageFields.bcc, text: z.string().max(MAX_INLINE_CHARS).optional() }),
    readOnly: false,
  }, async ({ uid, folder, text, ...forward }, runImap) => {
    try {
      const config = await getSmtpConfig(env);
      const original = await getOriginal(runImap, folder, uid);
      const body = original.text ?? (original.html ? htmlToText(original.html) : "");
      const excerpt = body.slice(0, MAX_INLINE_CHARS) + (body.length > MAX_INLINE_CHARS ? "\n[truncated]" : "");
      const context = ["---------- Forwarded message ----------", `From: ${original.from?.address ?? ""}`,
        `Date: ${original.date ?? ""}`, `Subject: ${original.subject ?? ""}`].map((line) => line.slice(0, 512));
      const inline = [text ?? "", "", ...context, "", excerpt].join("\n");
      return await submit(config, { ...forward, subject: safeSubject(original.subject, "Fwd"), text: inline });
    } catch (error) {
      translateMessageError(error);
    }
  });
}
