import type { MailSecrets } from "./security.ts";

/**
 * Worker bindings.
 *
 * Secrets (installed by `npm run setup`, never committed):
 *   IMAP_USERNAME, IMAP_PASSWORD, MCP_AUTH_TOKEN
 *
 * CONFIG is a KV namespace holding non-secret mail server config,
 * installed by `npm run setup` from config.jsonc.
 */
export interface Env extends Partial<MailSecrets> {
  /** KV namespace holding the server config. */
  CONFIG?: KVNamespace;
  /** SHA-256-pinned config key bound to this Worker version. */
  MAIL_CONFIG_KEY?: string;
  /** Per-client limit for failed bearer authentication attempts. */
  MCP_AUTH_FAILURES: RateLimit;
}
