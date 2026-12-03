# AGENTS.md — mcp-mail

`mcp-mail` is a Streamable HTTP MCP server on Cloudflare Workers. It uses IMAP
and can optionally send through SMTP. Both transports require TLS. Mail
credentials must never appear in MCP responses, logs, or commits.

## Development

- Read [README.md](README.md) for configuration, local development, and releases.
- Run `npm run typecheck` and `npm test`. Tests use disposable mail fixtures;
  do not use a production mailbox for tests.
- Run `npm run setup -- --dry-run` with nonproduction settings to validate a
  bundle without deploying. If a local `AGENTS/TASKS.md` exists, do not deploy
  while it has open tasks. Keep that file out of Git.

## Configuration hygiene

- Keep installation-specific paths, hostnames, account IDs, and credentials in
  ignored local configuration or the appropriate secret store. Commit only
  placeholders and generic examples.
- Change mail endpoints through the documented setup flow. The Worker verifies
  the pinned configuration before using mail credentials.
