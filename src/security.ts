const BEARER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
export const IMAP_STRING_PATTERN = /^[^\x00\r\n]*$/;

export interface MailSecrets {
  IMAP_USERNAME: string;
  IMAP_PASSWORD: string;
  MCP_AUTH_TOKEN: string;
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
