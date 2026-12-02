import type { Attachment, Email } from "cf-imap";

const MAX_BODY_CHARS = 20_000;
const MAX_HTML_CHARS = 8_000;
const MAX_ATTACHMENT_KB = 100;
const MAX_INLINED_ATTACHMENTS = 5;
const MAX_ATTACHMENT_METADATA = 20;
const MAX_FILENAME_CHARS = 256;
const MAX_MIME_TYPE_CHARS = 128;
const ATTACHMENT_LIMIT = `only files ≤ ${MAX_ATTACHMENT_KB} KB, max ${MAX_INLINED_ATTACHMENTS}`;

export interface EmailSummary extends Pick<Email, "uid" | "seq" | "from" | "to" | "subject" | "flags" | "size"> {
  date: string | null;
}

interface EmailAttachment extends Pick<Attachment, "filename" | "mimeType" | "size" | "isInline"> {
  contentBase64?: string;
}

export interface ReadEmailResult extends EmailSummary {
  folder: string;
  cc: Email["cc"];
  messageId: Email["messageID"];
  body: string;
  bodyTruncated: boolean;
  html?: string;
  htmlTruncated?: boolean;
  attachments: EmailAttachment[];
  attachmentsNote?: string;
}

interface EmailBodyOptions {
  folder: string;
  includeHtml: boolean;
  includeAttachments: boolean;
}

export const INCLUDE_ATTACHMENTS_DESCRIPTION = `Include attachment contents as base64 (${ATTACHMENT_LIMIT})`;

export function summarize(email: Email): EmailSummary {
  return {
    uid: email.uid,
    seq: email.seq,
    from: email.from,
    to: email.to,
    subject: email.subject,
    date: email.internalDate instanceof Date && Number.isFinite(email.internalDate.getTime()) ? email.internalDate.toISOString() : null,
    flags: email.flags,
    size: email.size,
  };
}

export function formatEmail(email: Email, { folder, includeHtml, includeAttachments }: EmailBodyOptions): ReadEmailResult {
  const { text, html } = email.body;
  const body = truncate(text ?? (html ? htmlToText(html) : ""), MAX_BODY_CHARS);
  const htmlBody = includeHtml && html ? truncate(html, MAX_HTML_CHARS) : undefined;
  let inlined = 0;
  const attachments = email.attachments.slice(0, MAX_ATTACHMENT_METADATA).map(({ filename, mimeType, size, isInline, contentBase64 }): EmailAttachment => {
    const inline = includeAttachments && size <= MAX_ATTACHMENT_KB * 1024 && inlined < MAX_INLINED_ATTACHMENTS;
    if (inline) inlined += 1;
    return {
      filename: truncate(filename, MAX_FILENAME_CHARS).text,
      mimeType: truncate(mimeType, MAX_MIME_TYPE_CHARS).text,
      size,
      isInline,
      ...(inline ? { contentBase64 } : {}),
    };
  });
  const attachmentsNote = [
    includeAttachments && inlined < attachments.length
      ? `Only attachments ≤ ${MAX_ATTACHMENT_KB} KB are inlined as base64 (max ${MAX_INLINED_ATTACHMENTS}); larger ones carry metadata only.`
      : "",
    email.attachments.length > attachments.length
      ? `${email.attachments.length - attachments.length} additional attachments omitted.`
      : "",
  ].filter(Boolean).join(" ");
  return {
    ...summarize(email),
    folder,
    cc: email.cc,
    messageId: email.messageID,
    body: body.text,
    bodyTruncated: body.truncated,
    ...(htmlBody ? { html: htmlBody.text, htmlTruncated: htmlBody.truncated } : {}),
    attachments,
    ...(attachmentsNote ? { attachmentsNote } : {}),
  };
}

function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars) + "\n[…truncated]", truncated: true };
}

/** Minimal HTML-to-text fallback for messages with no text/plain part. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(br|p|div|h[1-6]|li|tr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
