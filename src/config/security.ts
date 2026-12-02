const BEARER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
export const IMAP_STRING_PATTERN = /^[^\x00\r\n]*$/;

export interface MailSecrets {
  IMAP_USERNAME: string;
  IMAP_PASSWORD: string;
  MCP_AUTH_TOKEN: string;
  SMTP_USERNAME?: string;
  SMTP_PASSWORD?: string;
}

export function isBearerToken(value: unknown): value is string {
  return typeof value === "string" && BEARER_TOKEN_PATTERN.test(value);
}

export function isImapText(value: unknown): value is string {
  return typeof value === "string" && IMAP_STRING_PATTERN.test(value);
}

export function isImapCredential(value: unknown): value is string {
  return isImapText(value) && value.trim().length > 0;
}

// Leave room for the base64 expansion and AUTH PLAIN prefix within SMTP's
// 512-octet command limit. Include the two SASL PLAIN NUL separators.
export function smtpCredentialsFit(username: string, password: string): boolean {
  return new TextEncoder().encode(`\0${username}\0${password}`).length <= 370;
}
