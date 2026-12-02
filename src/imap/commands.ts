import type { CFImap, Email, FetchEmailsProps, ResponseItem } from "cf-imap";
import { isImapText } from "../config/security.ts";

export const MAX_RAW_MESSAGE_BYTES = 2 * 1024 * 1024;
export const MAX_DOWNLOAD_ATTACHMENT_BYTES = 1024 * 1024;
const MAX_FETCH_RESPONSE_BYTES = MAX_RAW_MESSAGE_BYTES + 64 * 1024;
/** Upper bound on IMAP FETCH roundtrips per tool call (scattered matches). */
const MAX_FETCH_RANGES = 10;

export class MessageNotFoundError extends Error {}
export class MessageTooLargeError extends Error {}

// cf-imap 1.0.0 does not expose raw octets or CREATE/RENAME. Keep the dependency's
// private command surface in this adapter, so authentication, modified UTF-7,
// command serialization and response framing still use the library.
function execute(imap: CFImap, command: string, maxResponseBytes?: number): Promise<{ items: ResponseItem[]; tagged: ResponseItem }> {
  return imap["command"](async () => {
    const stream = imap["stream"];
    if (!stream) throw new Error("No IMAP connection.");
    const tag = imap["nextTag"]();
    const appendChunk = stream["appendChunk"];
    if (maxResponseBytes !== undefined) {
      // Cap input before cf-imap allocates or accumulates literals, even if
      // the upstream server ignores the requested partial FETCH length.
      let remaining = maxResponseBytes - stream["buffer"].length;
      stream["appendChunk"] = (chunk: { value?: Uint8Array }) => {
        remaining -= chunk.value?.byteLength ?? 0;
        if (remaining < 0) {
          void stream["reader"].cancel().catch(() => undefined);
          throw new MessageTooLargeError();
        }
        appendChunk.call(stream, chunk);
      };
    }
    try {
      await imap["send"](tag, command);
      return await stream.readUntilTag(tag);
    } finally {
      if (maxResponseBytes !== undefined) stream["appendChunk"] = appendChunk;
    }
  });
}

function encodedFolder(imap: CFImap, folder: string): string {
  if (!folder || !isImapText(folder)) throw new Error("Invalid IMAP mailbox name.");
  const name = imap["encodeMailboxName"](folder);
  return `"${name.replace(/["\\]/g, "\\$&")}"`;
}

export async function createFolder(imap: CFImap, folder: string): Promise<void> {
  await execute(imap, `CREATE ${encodedFolder(imap, folder)}`);
}

export async function renameFolder(imap: CFImap, folder: string, destination: string): Promise<void> {
  await execute(imap, `RENAME ${encodedFolder(imap, folder)} ${encodedFolder(imap, destination)}`);
}

export async function transferMessage(
  imap: CFImap, operation: "copy" | "move", uid: number, destination: string,
) {
  checkUid(uid);
  const { items, tagged } = await execute(imap, `UID ${operation.toUpperCase()} ${uid} ${encodedFolder(imap, destination)}`);
  for (const { line } of [...items, tagged]) {
    const result = /^(?:\*|\S+) OK \[COPYUID (\d+) ([\d:,]+) ([\d:,]+)\]/i.exec(line);
    if (result) return { uidValidity: Number(result[1]), sourceUIDs: result[2], destUIDs: result[3] };
  }
  return null;
}

export async function changeSystemFlags(
  imap: CFImap, uid: number, mode: "add" | "remove", flags: readonly ("Seen" | "Answered" | "Flagged" | "Draft" | "Deleted")[],
): Promise<string[] | null> {
  checkUid(uid);
  const update = mode === "add" ? "+FLAGS" : "-FLAGS";
  const targetFlags = flags.map((flag) => `\\${flag}`).join(" ");
  const { items } = await execute(imap, `UID STORE ${uid} ${update} (${targetFlags})`);
  let currentFlags: string[] | null = null;
  for (const { line } of items) {
    const attributes = /^\* \d+ FETCH \((.+)\)$/i.exec(line)?.[1];
    if (!attributes) continue;
    const reported = /(?:^|\s)FLAGS \(([^)]*)\)/i.exec(attributes)?.[1];
    // Keywords can contain UID-like tokens; exclude the FLAGS list before matching UID.
    const actualUid = numberAttribute(attributes.replace(/\bFLAGS \([^)]*\)/i, ""), "UID");
    if (actualUid === uid && reported !== undefined) {
      currentFlags = reported.split(/\s+/).filter(Boolean).map((flag) => flag.replace(/^\\/, ""));
    }
  }
  return currentFlags;
}

export async function fetchRawMessage(imap: CFImap, folder: string, uid: number): Promise<Uint8Array> {
  checkUid(uid);
  await imap.examine(folder);
  const command = `UID FETCH ${uid} (UID RFC822.SIZE BODY.PEEK[]<0.${MAX_RAW_MESSAGE_BYTES}>)`;
  const { items } = await execute(imap, command, MAX_FETCH_RESPONSE_BYTES);

  // A literal's prefix and trailing attributes are separate stream items. UID
  // and size may appear on either side; don't confuse unrelated unsolicited FETCH
  // (e.g. flags) with the requested body.
  const bodies = items.flatMap(({ line, literal }, index) => {
    const body = /^\* \d+ FETCH \((.*?)BODY\[\]<0> (\{\d+\+?\}|"((?:[^"\\]|\\["\\])*)")\s*(.*)$/i.exec(line);
    if (!body) return [];
    const tail = literal ? items[index + 1]?.line : body[4];
    if (!tail || !/^\s*(?:(?:(?:UID|RFC822\.SIZE) \d+|(?:FLAGS|MODSEQ) \([^)]*\))\s*)*\)$/i.test(tail)) {
      throw new Error("Unexpected IMAP body response.");
    }
    const attributes = `${body[1]} ${tail.slice(0, -1)}`.replace(/\b(?:FLAGS|MODSEQ) \([^)]*\)/gi, "");
    return [{
      uid: numberAttribute(attributes, "UID"),
      size: numberAttribute(attributes, "RFC822\\.SIZE"),
      literal: literal ?? new TextEncoder().encode(body[3]?.replace(/\\(["\\])/g, "$1")),
    }];
  });
  const message = bodies.find((body) => body.uid === uid);
  if (!message) throw new MessageNotFoundError();
  if (message.size > MAX_RAW_MESSAGE_BYTES || message.literal.length > MAX_RAW_MESSAGE_BYTES) {
    throw new MessageTooLargeError();
  }
  if (message.size !== message.literal.length) throw new Error("Incomplete IMAP body response.");
  return message.literal;
}

function checkUid(uid: number): void {
  if (!Number.isInteger(uid) || uid < 1 || uid > 0xFFFFFFFF) throw new Error("Invalid IMAP UID.");
}

function numberAttribute(attributes: string, name: string): number {
  return Number(new RegExp(`(?:^|\\s)${name} (\\d+)\\b`, "i").exec(attributes)?.[1]);
}

export function encodeBase64(bytes: Uint8Array): string {
  // Avoid passing megabytes as arguments to a single call.
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

type SequenceRange = Extract<FetchEmailsProps["limit"], [number, number]>;

export function fetchHeaders(imap: CFImap, range: SequenceRange): Promise<Email[]> {
  return imap.fetchEmails({ limit: range, fetchBody: false });
}

export function newestFirst(a: Email, b: Email): number {
  return b.seq - a.seq;
}

/**
 * Fetch headers for scattered sequence numbers, newest first.
 * Groups consecutive numbers into ranges to bound IMAP roundtrips.
 */
export async function fetchNewestHeaders(
  imap: CFImap,
  sequences: readonly number[],
  limit: number,
): Promise<{ emails: Email[]; totalMatches: number; rangesTruncated: boolean }> {
  const totalMatches = sequences.length;
  const wanted = [...sequences].sort((a, b) => b - a).slice(0, limit);
  const ranges = toRanges(wanted);
  const kept = ranges.slice(0, MAX_FETCH_RANGES);
  const emails: Email[] = [];
  for (const range of kept) {
    emails.push(...await fetchHeaders(imap, range));
  }
  emails.sort(newestFirst);
  return { emails, totalMatches, rangesTruncated: ranges.length > kept.length };
}

/** Group already-descending sequence numbers into contiguous [lo, hi] ranges. */
function toRanges(sequences: readonly number[]): SequenceRange[] {
  const ranges: SequenceRange[] = [];
  for (const n of new Set(sequences)) {
    const last = ranges[ranges.length - 1];
    if (last && last[0] === n + 1) last[0] = n;
    else ranges.push([n, n]);
  }
  return ranges;
}
