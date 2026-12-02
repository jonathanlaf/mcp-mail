import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult, StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import type { CFImap, Folder, SearchEmailsProps } from "cf-imap";
import { z } from "zod";
import { formatEmail, INCLUDE_ATTACHMENTS_DESCRIPTION, summarize } from "./email.ts";
import type { EmailSummary, ReadEmailResult } from "./email.ts";
import type { Env } from "./env.ts";
import { fetchHeaders, fetchNewestHeaders, ImapConfigurationError, newestFirst, withImap } from "./imap.ts";
import { IMAP_STRING_PATTERN, isImapText } from "./security.ts";

export const MAIL_SERVER_INFO = { name: "mcp-mail", version: "1.0.0" };

const MAX_LIST_COUNT = 50;
const MAX_SEARCH_RESULTS = 25;
const MAX_FOLDER_COUNT = 50;
const TEXT_SEARCH_FIELDS = ["from", "to", "subject", "body", "text"] as const;
const FLAG_SEARCH_FIELDS = ["seen", "flagged"] as const;

// cf-imap quotes strings but does not reject command delimiters itself.
const imapString = z.string().regex(IMAP_STRING_PATTERN, "IMAP text cannot contain NUL or line breaks.");
const folderField = imapString.min(1).default("INBOX").describe("IMAP mailbox, e.g. INBOX");
const messageNumber = z.number().int().positive();
const resultCount = (max: number) => z.number().int().min(1).max(max).default(10);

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

type StatusItem = NonNullable<Parameters<CFImap["status"]>[1]>[number];
type MailboxStatusResult = { folder: string } & Partial<Record<Lowercase<StatusItem>, number>>;

interface MailToolResults {
  list_emails: ListEmailsResult;
  search_emails: SearchEmailsResult;
  read_email: ReadEmailResult;
  list_folders: { folders: Folder[]; foldersTruncated?: boolean };
  mailbox_status: MailboxStatusResult;
  mark_email: MarkEmailResult;
}

interface ToolDefinition<Input> {
  title: string;
  description: string;
  inputSchema: StandardSchemaWithJSON<unknown, Input>;
  readOnly?: boolean;
}

type RunImap = <Result>(operation: (imap: CFImap) => Promise<Result>) => Promise<Result>;

/** Only errors with messages explicitly intended for MCP clients use this class. */
class MailToolError extends Error {}

function toolFailure(error: unknown): CallToolResult {
  let message = "The IMAP operation failed.";
  if (error instanceof MailToolError) {
    message = error.message;
  } else if (error instanceof ImapConfigurationError) {
    message = "IMAP configuration is missing or invalid. Run setup or check the local configuration.";
  }
  // IMAP server errors may echo authentication commands or private data.
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

export function createMailServer(env: Env): McpServer {
  const server = new McpServer(MAIL_SERVER_INFO);
  const runImap: RunImap = (operation) => withImap(env, operation);

  function register<Name extends keyof MailToolResults, Input>(
    name: Name,
    { readOnly = true, ...definition }: ToolDefinition<Input>,
    execute: (args: NoInfer<Input>, imap: RunImap) => Promise<MailToolResults[NoInfer<Name>]>,
  ): void {
    server.registerTool(
      name,
      { ...definition, ...(readOnly ? { annotations: { readOnlyHint: true } } : {}) },
      async (args) => {
        try {
          const result = await execute(args, runImap);
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
          return toolFailure(error);
        }
      },
    );
  }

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
    async ({ folder, count, unseenOnly }, imapOperation) => imapOperation(async (imap) => {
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
    async ({ folder, limit, since, ...filters }, imapOperation) => {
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
      description: "Fetch one full email by UID (preferred, stable) or sequence number. Bodies are truncated to stay small.",
      inputSchema: z.object({
        folder: folderField,
        uid: messageNumber.optional().describe("Message UID from list_emails/search_emails"),
        seq: messageNumber.optional().describe("Sequence number (less stable than UID)"),
        includeHtml: z.boolean().default(false).describe("Also include the raw HTML body (truncated)"),
        includeAttachments: z.boolean().default(false).describe(INCLUDE_ATTACHMENTS_DESCRIPTION),
      }),
    },
    async ({ uid, seq, ...options }, imapOperation) => {
      const { folder } = options;
      const target = uid ?? seq;
      if (target === undefined) throw new MailToolError("Provide uid (preferred) or seq.");
      return imapOperation(async (imap) => {
        await imap.selectFolder(folder);
        const [email] = uid !== undefined
          ? await imap.fetchEmails({ limit: [uid, uid], useUid: true, fetchBody: true })
          : await imap.fetchEmails({ limit: target, fetchBody: true });
        if (!email) {
          const identifier = uid !== undefined ? `UID ${uid}` : `seq ${target}`;
          throw new MailToolError(`No message found in ${folder} (${identifier}).`);
        }
        return formatEmail(email, options);
      });
    },
  );

  register(
    "list_folders",
    {
      title: "List folders",
      description: "List available IMAP mailboxes (INBOX, Sent, Archive, …).",
      inputSchema: z.object({}),
    },
    async (_args, imapOperation) => imapOperation(async (imap) => {
      const { personal } = await imap.getNamespaces();
      const prefix = personal[0]?.prefix ?? "";
      if (!isImapText(prefix)) throw new MailToolError("The IMAP server provided an invalid folder namespace.");
      const folders = await imap.getFolders(prefix, "*");
      return {
        folders: folders.slice(0, MAX_FOLDER_COUNT),
        ...(folders.length > MAX_FOLDER_COUNT ? { foldersTruncated: true } : {}),
      };
    }),
  );

  register(
    "mailbox_status",
    {
      title: "Mailbox status",
      description: "Message counts for a folder (total, unseen, next UID).",
      inputSchema: z.object({ folder: folderField }),
    },
    async ({ folder }, imapOperation) => imapOperation(async (imap) => ({ folder, ...await imap.status(folder) })),
  );

  register(
    "mark_email",
    {
      title: "Mark email",
      description: "Set \\Seen (read/unread) and/or \\Flagged (starred) flags on one message by UID.",
      inputSchema: z.object({
        folder: folderField,
        uid: messageNumber.describe("Message UID"),
        seen: z.boolean().optional().describe("true = mark read, false = mark unread"),
        flagged: z.boolean().optional().describe("true = star, false = unstar"),
      }),
      readOnly: false,
    },
    async ({ folder, uid, seen, flagged }, imapOperation) => {
      if (seen === undefined && flagged === undefined) throw new MailToolError("Provide seen and/or flagged.");
      return imapOperation(async (imap) => {
        await imap.selectFolder(folder);
        const add: string[] = [];
        const remove: string[] = [];
        if (seen !== undefined) (seen ? add : remove).push("Seen");
        if (flagged !== undefined) (flagged ? add : remove).push("Flagged");
        let updated: Awaited<ReturnType<CFImap["storeFlags"]>> = [];
        if (add.length > 0) updated = await imap.storeFlags(String(uid), add, "add", true);
        if (remove.length > 0) updated = await imap.storeFlags(String(uid), remove, "remove", true);
        return { folder, uid, flags: updated[0]?.flags ?? [] };
      });
    },
  );

  return server;
}
