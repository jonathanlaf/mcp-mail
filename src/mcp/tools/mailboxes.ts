import type { CFImap, Folder } from "cf-imap";
import { z } from "zod";
import { isImapText } from "../../config/security.ts";
import { folderField } from "./fields.ts";
import { MailToolError } from "./register.ts";
import type { RegisterTool } from "./register.ts";

const MAX_FOLDER_COUNT = 50;

type StatusItem = NonNullable<Parameters<CFImap["status"]>[1]>[number];
type MailboxStatusResult = { folder: string } & Partial<Record<Lowercase<StatusItem>, number>>;

export function registerMailboxTools(register: RegisterTool): void {
  register(
    "list_folders",
    {
      title: "List folders",
      description: "List available IMAP mailboxes (INBOX, Sent, Archive, …).",
      inputSchema: z.object({}),
    },
    async (_args, imapOperation): Promise<{ folders: Folder[]; foldersTruncated?: boolean }> => imapOperation(async (imap) => {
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
    async ({ folder }, imapOperation): Promise<MailboxStatusResult> => imapOperation(async (imap) => ({ folder, ...await imap.status(folder) })),
  );
}
