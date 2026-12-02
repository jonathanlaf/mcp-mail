import type { Env } from "./env.ts";
import { isMailConfigKey, isMailEndpoint, mailConfigKey } from "./mail.ts";
import type { MailEndpoint } from "./mail.ts";

export class MailConfigurationError extends Error {}

/** KV is mutable. Use its endpoint only if the bytes match this version's deployment pin. */
export async function getMailConfig(env: Env): Promise<MailEndpoint & Record<string, unknown>> {
  const key = env.MAIL_CONFIG_KEY;
  if (!isMailConfigKey(key)) throw new MailConfigurationError();

  const raw = await env.CONFIG?.get(key, "arrayBuffer");
  if (!raw || key !== await mailConfigKey(raw)) throw new MailConfigurationError();

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    throw new MailConfigurationError();
  }
  if (!isMailEndpoint(parsed)) throw new MailConfigurationError();
  return parsed;
}
