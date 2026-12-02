import { CFImap } from "cf-imap";
import type { Env } from "../config/env.ts";
import { getMailConfig, MailConfigurationError } from "../config/pinned-mail.ts";
import { isImapCredential } from "../config/security.ts";

/** Open an IMAP connection, run `fn`, then always log out. One connection per tool call. */
export async function withImap<T>(env: Env, fn: (imap: CFImap) => Promise<T>): Promise<T> {
  const { IMAP_USERNAME: username, IMAP_PASSWORD: password } = env;
  if (!isImapCredential(username) || !isImapCredential(password)) {
    throw new MailConfigurationError();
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
