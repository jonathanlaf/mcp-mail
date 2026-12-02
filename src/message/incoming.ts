import PostalMime from "postal-mime";
import type { CFImap } from "cf-imap";
import { fetchRawMessage } from "../imap/commands.ts";

export async function readIncoming(imap: CFImap, folder: string, uid: number) {
  const raw = await fetchRawMessage(imap, folder, uid);
  return PostalMime.parse(raw, {
    maxNestingDepth: 32,
    maxHeadersSize: 256 * 1024,
    maxPartCount: 256,
    forceRfc822Attachments: true,
  });
}
