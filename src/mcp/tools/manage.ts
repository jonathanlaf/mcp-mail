import { z } from "zod";
import { changeSystemFlags, createFolder, encodeBase64, fetchRawMessage, MAX_DOWNLOAD_ATTACHMENT_BYTES,
  MessageNotFoundError, MessageTooLargeError, renameFolder, transferMessage } from "../../imap/commands.ts";
import { formatMessage, MessageFormatError, messageFields } from "../../message/format.ts";
import { readIncoming } from "../../message/incoming.ts";
import { folderField, imapString, uidField, uidValidityField } from "./fields.ts";
import { MailToolError, selectForMutation } from "./register.ts";
import type { RegisterTool } from "./register.ts";

const mailboxField = imapString.min(1).max(512);
const uidTarget = { folder: folderField, uid: uidField };
const mutationTarget = { ...uidTarget, uidValidity: uidValidityField };

export function translateMessageError(error: unknown): never {
  if (error instanceof MessageNotFoundError) throw new MailToolError("No message found for this UID.");
  if (error instanceof MessageTooLargeError) throw new MailToolError("The raw message exceeds 2 MiB.");
  if (error instanceof MessageFormatError) throw new MailToolError(error.message);
  throw error;
}

export function registerManagementTools(register: RegisterTool): void {
  for (const operation of ["copy", "move"] as const) {
    const title = operation === "copy" ? "Copy email" : "Move email";
    register(`${operation}_email`, {
      title,
      description: `${title} by UID to an existing folder.${operation === "move" ? " Requires server support for UID MOVE." : ""}`,
      inputSchema: z.object({ ...mutationTarget, destination: mailboxField }),
      readOnly: false,
    }, async ({ folder, uid, uidValidity, destination }, runImap) => {
      if (folder === destination || (isInbox(folder) && isInbox(destination))) {
        throw new MailToolError("Choose a destination different from the source folder.");
      }
      return runImap(async (imap) => {
        if (operation === "move" && !supportsMove(await imap.capability())) {
          throw new MailToolError("This IMAP server does not support UID MOVE; no fallback expunge was attempted.");
        }
        await selectForMutation(imap, folder, uidValidity);
        const mapping = await transferMessage(imap, operation, uid, destination);
        return { folder, uid, destination, status: "accepted_by_imap", mapping };
      });
    });
  }

  register("save_draft", {
    title: "Save draft",
    description: "Append an unsent draft to an existing drafts folder. This does not send email.",
    inputSchema: z.strictObject({ ...messageFields, folder: mailboxField.describe("Existing drafts folder (provider-specific)") }),
    readOnly: false,
  }, async ({ folder, ...fields }, runImap) => {
    try {
      const { raw, messageId } = formatMessage(fields, { draft: true });
      const append = await runImap((imap) => imap.append(folder, raw, ["Draft"]));
      return { folder, messageId, status: "saved_as_draft", ...(append ?? {}) };
    } catch (error) {
      translateMessageError(error);
    }
  });

  register("set_email_flags", {
    title: "Set email flags",
    description: "Add or remove system flags for one UID, without replacing its other flags. Use mark_deleted or undelete_email for the Deleted flag.",
    inputSchema: z.object({
      ...mutationTarget,
      mode: z.enum(["add", "remove"]),
      flags: z.array(z.enum(["Seen", "Answered", "Flagged", "Draft"])).min(1).max(4),
    }),
    readOnly: false,
  }, async ({ folder, uid, uidValidity, mode, flags }, runImap) => runImap(async (imap) => {
    await selectForMutation(imap, folder, uidValidity);
    const updated = await changeSystemFlags(imap, uid, mode, [...new Set(flags)]);
    return { folder, uid, status: "accepted_by_imap", flags: updated };
  }));

  for (const [name, mode, title] of [
    ["mark_deleted", "add", "Mark email deleted"],
    ["undelete_email", "remove", "Clear email deletion flag"],
  ] as const) {
    register(name, {
      title,
      description: `${title} by UID. Only the \\Deleted flag changes; this operation never expunges mail.`,
      inputSchema: z.object(mutationTarget),
      readOnly: false,
    }, async ({ folder, uid, uidValidity }, runImap) => runImap(async (imap) => {
      await selectForMutation(imap, folder, uidValidity);
      const updated = await changeSystemFlags(imap, uid, mode, ["Deleted"]);
      return { folder, uid, status: "accepted_by_imap", flags: updated };
    }));
  }

  register("get_raw_email", {
    title: "Get raw email",
    description: "Fetch the original RFC 5322 message bytes by UID as base64 (maximum 2 MiB before base64). Does not mark read.",
    inputSchema: z.object(uidTarget),
  }, async ({ folder, uid }, runImap) => {
    try {
      const raw = await runImap((imap) => fetchRawMessage(imap, folder, uid));
      return { folder, uid, size: raw.length, contentBase64: encodeBase64(raw) };
    } catch (error) {
      translateMessageError(error);
    }
  });

  register("download_attachment", {
    title: "Download attachment",
    description: "List attachments by omitting attachmentIndex, or download one by its zero-based index from that list. Limits: 2 MiB source message, 1 MiB decoded attachment.",
    inputSchema: z.object({ ...uidTarget, attachmentIndex: z.number().int().min(0).max(255).optional() }),
  }, async ({ folder, uid, attachmentIndex }, runImap) => {
    try {
      const { attachments } = await runImap((imap) => readIncoming(imap, folder, uid));
      const describe = ({ filename, mimeType, content }: (typeof attachments)[number], index: number) => {
        if (typeof content === "string") throw new Error("Unexpected attachment encoding.");
        return { index, filename: filename?.slice(0, 256) ?? null, mimeType: mimeType.slice(0, 128), size: content.byteLength };
      };
      if (attachmentIndex === undefined) return { folder, uid, attachments: attachments.map(describe) };
      const attachment = attachments[attachmentIndex];
      if (!attachment) throw new MailToolError("No attachment found for this index.");
      const { content } = attachment;
      if (typeof content === "string") throw new Error("Unexpected attachment encoding.");
      if (content.byteLength > MAX_DOWNLOAD_ATTACHMENT_BYTES) throw new MailToolError("The decoded attachment exceeds 1 MiB.");
      const bytes = content instanceof Uint8Array ? content : new Uint8Array(content);
      return { folder, uid, ...describe(attachment, attachmentIndex), contentBase64: encodeBase64(bytes) };
    } catch (error) {
      translateMessageError(error);
    }
  });

  register("create_folder", {
    title: "Create folder",
    description: "Create a mailbox. Use the provider's namespace delimiter for nested folders.",
    inputSchema: z.object({ folder: mailboxField }),
    readOnly: false,
  }, async ({ folder }, runImap) => {
    if (isInbox(folder)) throw new MailToolError("INBOX is a reserved mailbox name.");
    await runImap((imap) => createFolder(imap, folder));
    return { folder, status: "created" };
  });

  register("rename_folder", {
    title: "Rename folder",
    description: "Rename an existing mailbox. The server may rename any child mailboxes with it.",
    inputSchema: z.object({ folder: mailboxField, destination: mailboxField }),
    readOnly: false,
  }, async ({ folder, destination }, runImap) => {
    if (isInbox(folder) || isInbox(destination)) throw new MailToolError("INBOX is a reserved mailbox name.");
    if (folder === destination) throw new MailToolError("Choose a different mailbox name.");
    await runImap((imap) => renameFolder(imap, folder, destination));
    return { folder, destination, status: "renamed" };
  });

  register("delete_folder", {
    title: "Delete empty folder",
    description: "Refuses to delete INBOX, non-empty folders, or folders whose emptiness cannot be guaranteed atomically. Standard IMAP cannot guarantee this.",
    inputSchema: z.object({ folder: mailboxField }),
    readOnly: false,
  }, async ({ folder }) => {
    if (isInbox(folder)) throw new MailToolError("INBOX cannot be deleted.");
    // IMAP DELETE is not conditional on existence of messages (including ones
    // flagged Deleted). STATUS/EXAMINE followed by DELETE has a delivery race.
    throw new MailToolError("This server cannot safely delete a folder: standard IMAP has no atomic delete-if-empty command.");
  });
}

function isInbox(folder: string): boolean {
  return folder.toUpperCase() === "INBOX";
}

function supportsMove(capabilities: string[]): boolean {
  return capabilities.some((capability) => /^(?:MOVE|IMAP4rev2)$/i.test(capability));
}
