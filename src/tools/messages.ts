import type { SearchEmailsProps } from "cf-imap";
import { z } from "zod";
import { formatEmail, INCLUDE_ATTACHMENTS_DESCRIPTION, summarize } from "../email.ts";
import type { EmailSummary, ReadEmailResult } from "../email.ts";
import { changeSystemFlags, MAX_RAW_MESSAGE_BYTES } from "../imap-commands.ts";
import { fetchHeaders, fetchNewestHeaders, newestFirst } from "../imap.ts";
import { folderField, imapString, messageNumber, resultCount, uidField, uidValidityField } from "./fields.ts";
import { MailToolError, selectForMutation } from "./register.ts";
import type { RegisterTool } from "./register.ts";

const MAX_LIST_COUNT = 50;
const MAX_SEARCH_RESULTS = 25;
const TEXT_SEARCH_FIELDS = ["from", "to", "subject", "body", "text"] as const;
const FLAG_SEARCH_FIELDS = ["seen", "flagged"] as const;

interface EmailHeadersResult {
  folder: string;
  emails: EmailSummary[];
  rangesTruncated?: boolean;
}

interface ListEmailsResult extends EmailHeadersResult {
  total: number;
  unseen?: number;
}

interface SearchEmailsResult extends EmailHeadersResult {
  matches: number;
}

interface MarkEmailResult {
  folder: string;
  uid: number;
  flags: string[];
}

export function registerReadMessageTools(register: RegisterTool): void {
  register(
    "list_emails",
    {
      title: "List emails",
      description:
        "List the most recent emails in a folder (headers only: from, to, subject, date, flags). Use read_email to fetch a full message by UID.",
      inputSchema: z.object({
        folder: folderField,
        count: resultCount(MAX_LIST_COUNT).describe("How many recent emails to list"),
        unseenOnly: z.boolean().default(false).describe("If true, list only unread emails"),
      }),
    },
    async ({ folder, count, unseenOnly }, imapOperation): Promise<ListEmailsResult> => imapOperation(async (imap) => {
      const { emails: total } = await imap.selectFolder(folder);
      if (total === 0) return { folder, total, emails: [] };
      if (unseenOnly) {
        const sequences = await imap.searchEmails({ seen: false });
        if (sequences.length === 0) return { folder, total, unseen: 0, emails: [] };
        const { emails, totalMatches, rangesTruncated } = await fetchNewestHeaders(imap, sequences, count);
        return { folder, total, unseen: totalMatches, rangesTruncated, emails: emails.map(summarize) };
      }
      const emails = await fetchHeaders(imap, [Math.max(1, total - count + 1), total]);
      return { folder, total, emails: emails.sort(newestFirst).map(summarize) };
    }),
  );

  register(
    "search_emails",
    {
      title: "Search emails",
      description:
        "Search a folder by sender, recipient, subject, or body text (headers of the newest matches). At least one criterion is required.",
      inputSchema: z.object({
        folder: folderField,
        from: imapString.optional().describe("Sender substring, e.g. apple.com"),
        to: imapString.optional().describe("Recipient substring"),
        subject: imapString.optional().describe("Subject substring"),
        body: imapString.optional().describe("Body substring"),
        text: imapString.optional().describe("Substring anywhere in the message"),
        since: z.iso.date().optional().describe("Only messages since this date (YYYY-MM-DD)"),
        seen: z.boolean().optional().describe("true = only read, false = only unread"),
        flagged: z.boolean().optional().describe("true = only flagged/starred"),
        limit: resultCount(MAX_SEARCH_RESULTS),
      }),
    },
    async ({ folder, limit, since, ...filters }, imapOperation): Promise<SearchEmailsResult> => {
      const hasFilter = TEXT_SEARCH_FIELDS.some((field) => Boolean(filters[field]))
        || FLAG_SEARCH_FIELDS.some((field) => filters[field] !== undefined)
        || since !== undefined;
      if (!hasFilter) {
        throw new MailToolError("Provide at least one search criterion (from, to, subject, body, text, since, seen, flagged).");
      }
      const criteria: SearchEmailsProps = {};
      for (const field of TEXT_SEARCH_FIELDS) {
        const value = filters[field];
        if (value !== undefined) criteria[field] = value;
      }
      if (since !== undefined) criteria.since = new Date(since);
      // cf-imap treats a present but undefined flag as an explicit negative filter.
      for (const field of FLAG_SEARCH_FIELDS) {
        const value = filters[field];
        if (value !== undefined) criteria[field] = value;
      }
      return imapOperation(async (imap) => {
        await imap.selectFolder(folder);
        const sequences = await imap.searchEmails(criteria);
        if (sequences.length === 0) return { folder, matches: 0, emails: [] };
        const { emails, totalMatches, rangesTruncated } = await fetchNewestHeaders(imap, sequences, limit);
        return { folder, matches: totalMatches, rangesTruncated, emails: emails.map(summarize) };
      });
    },
  );

  register(
    "read_email",
    {
      title: "Read email",
      description: "Fetch one email by UID or sequence number. Raw messages are limited to 2 MiB; bodies are truncated to stay small.",
      inputSchema: z.object({
        folder: folderField,
        uid: uidField.optional().describe("Message UID from list_emails/search_emails"),
        seq: messageNumber.optional().describe("Sequence number (less stable than UID)"),
        includeHtml: z.boolean().default(false).describe("Also include the raw HTML body (truncated)"),
        includeAttachments: z.boolean().default(false).describe(INCLUDE_ATTACHMENTS_DESCRIPTION),
      }),
    },
    async ({ uid, seq, ...options }, imapOperation): Promise<ReadEmailResult> => {
      const { folder } = options;
      const target = uid ?? seq;
      if (target === undefined) throw new MailToolError("Provide uid (preferred) or seq.");
      return imapOperation(async (imap) => {
        await imap.selectFolder(folder);
        const common = { fetchBody: true, byteLimit: MAX_RAW_MESSAGE_BYTES };
        const messages = uid !== undefined
          ? await imap.fetchEmails({ ...common, limit: [uid, uid], useUid: true })
          : await imap.fetchEmails({ ...common, limit: target });
        const email = messages.find((message) => uid !== undefined ? message.uid === uid : message.seq === target);
        if (!email) {
          const identifier = uid !== undefined ? `UID ${uid}` : `seq ${target}`;
          throw new MailToolError(`No message found in ${folder} (${identifier}).`);
        }
        if (email.size > MAX_RAW_MESSAGE_BYTES) throw new MailToolError("The raw message exceeds 2 MiB.");
        return formatEmail(email, options);
      });
    },
  );
}

export function registerMarkEmail(register: RegisterTool): void {
  register(
    "mark_email",
    {
      title: "Mark email",
      description: "Set \\Seen (read/unread) and/or \\Flagged (starred) flags on one message by UID.",
      inputSchema: z.object({
        folder: folderField,
        uid: uidField,
        uidValidity: uidValidityField,
        seen: z.boolean().optional().describe("true = mark read, false = mark unread"),
        flagged: z.boolean().optional().describe("true = star, false = unstar"),
      }),
      readOnly: false,
    },
    async ({ folder, uid, uidValidity, seen, flagged }, imapOperation): Promise<MarkEmailResult> => {
      if (seen === undefined && flagged === undefined) throw new MailToolError("Provide seen and/or flagged.");
      return imapOperation(async (imap) => {
        await selectForMutation(imap, folder, uidValidity);
        const add: ("Seen" | "Flagged")[] = [];
        const remove: ("Seen" | "Flagged")[] = [];
        if (seen !== undefined) (seen ? add : remove).push("Seen");
        if (flagged !== undefined) (flagged ? add : remove).push("Flagged");
        let flags: string[] | null = null;
        if (add.length > 0) flags = await changeSystemFlags(imap, uid, "add", add);
        if (remove.length > 0) flags = await changeSystemFlags(imap, uid, "remove", remove);
        return { folder, uid, flags: flags ?? [] };
      });
    },
  );
}
