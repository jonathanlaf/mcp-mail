import { CFImap } from "cf-imap";
import type { Email, FetchEmailsProps } from "cf-imap";
import { isMailConfigKey, isMailEndpoint, mailConfigKey } from "./config.ts";
import type { MailEndpoint } from "./config.ts";
import type { Env } from "./env.ts";
import { isImapCredential } from "./security.ts";

export class ImapConfigurationError extends Error {}

/** KV is mutable. Use its endpoint only if the bytes match this version's deployment pin. */
export async function getMailConfig(env: Env): Promise<MailEndpoint & Record<string, unknown>> {
  const key = env.MAIL_CONFIG_KEY;
  if (!isMailConfigKey(key)) throw new ImapConfigurationError();

  const raw = await env.CONFIG?.get(key, "arrayBuffer");
  if (!raw || key !== await mailConfigKey(raw)) throw new ImapConfigurationError();

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    throw new ImapConfigurationError();
  }
  if (!isMailEndpoint(parsed)) throw new ImapConfigurationError();
  return parsed;
}

/** Upper bound on IMAP FETCH roundtrips per tool call (scattered matches). */
const MAX_FETCH_RANGES = 10;

/** Open an IMAP connection, run `fn`, then always log out. One connection per tool call. */
export async function withImap<T>(env: Env, fn: (imap: CFImap) => Promise<T>): Promise<T> {
  const { IMAP_USERNAME: username, IMAP_PASSWORD: password } = env;
  if (!isImapCredential(username) || !isImapCredential(password)) {
    throw new ImapConfigurationError();
  }
  const config = await getMailConfig(env);
  const imap = new CFImap({
    host: config.imapHost,
    port: config.imapPort,
    tls: true,
    auth: { username: username.trim(), password },
    timeoutMs: 20000,
  });
  try {
    await imap.connect();
    return await fn(imap);
  } finally {
    await imap.logout().catch(() => undefined);
  }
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

