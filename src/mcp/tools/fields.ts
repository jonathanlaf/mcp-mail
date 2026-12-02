import { z } from "zod";
import { IMAP_STRING_PATTERN } from "../../config/security.ts";

// cf-imap quotes strings but does not reject command delimiters itself.
export const imapString = z.string().regex(IMAP_STRING_PATTERN, "IMAP text cannot contain NUL or line breaks.");
export const folderField = imapString.min(1).default("INBOX").describe("IMAP mailbox, e.g. INBOX");
export const messageNumber = z.number().int().positive();
export const uidField = messageNumber.max(0xFFFFFFFF).describe("Message UID (not a sequence number)");
export const uidValidityField = messageNumber.max(0xFFFFFFFF).optional()
  .describe("Expected UIDVALIDITY from mailbox_status. Supply this when using a previously recorded UID.");
export const resultCount = (max: number) => z.number().int().min(1).max(max).default(10);
