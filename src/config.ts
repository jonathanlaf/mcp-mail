const DNS_HOSTNAME_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export const MAIL_CONFIG_FILENAME = "mail.json";
const MAIL_CONFIG_KEY_PREFIX = `${MAIL_CONFIG_FILENAME}:`;

export interface MailEndpoint {
  imapHost: string;
  imapPort: number;
}

export interface MailConfig extends MailEndpoint {
  smtpHost: string;
  smtpPort: number;
  smtpTls?: SmtpTlsMode;
  address: string;
}

export type SmtpTlsMode = "implicit" | "starttls";

export function isSmtpTlsMode(value: unknown): value is SmtpTlsMode {
  return value === "implicit" || value === "starttls";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isHostname(value: unknown): value is string {
  return typeof value === "string" && value.length <= 253 && DNS_HOSTNAME_PATTERN.test(value);
}

export function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function isMailConfigKey(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(MAIL_CONFIG_KEY_PREFIX)
    && SHA256_PATTERN.test(value.slice(MAIL_CONFIG_KEY_PREFIX.length));
}

export function isMailEndpoint(value: unknown): value is MailEndpoint & Record<string, unknown> {
  return isRecord(value) && isHostname(value["imapHost"]) && isPort(value["imapPort"]);
}

export async function mailConfigKey(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const fingerprint = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return MAIL_CONFIG_KEY_PREFIX + fingerprint;
}
