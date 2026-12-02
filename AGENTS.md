# AGENTS.md — mcp-mail

## What this is
`mcp-mail` is a generic mail-over-MCP server on Cloudflare Workers. Its tools
use Streamable HTTP; the Worker runs IMAP with `cf-imap` and can optionally
submit mail with SMTP. Mail credentials are never returned to MCP clients.
Both transports require TLS and password or app-password authentication.

## Paths — read this first
- **Live project root: `C:\Users\jonat\Codes\mcp-mail`** (open new sessions here).
- `C:\Users\jonat\Codes\secure-vault-for-muse-mcp` is the STALE pre-rename copy.
  It was locked by the session that created the new folder — safe to delete once
  no session or editor holds it. The new folder was verified byte-identical
  (excluding regenerable `node_modules`/caches) with a clean `tsc --noEmit`.

## Live deployment (verified working)
- The current live deployment predates the SMTP and mailbox-management changes.
  Do not deploy while [AGENTS/TASKS.md](AGENTS/TASKS.md) has open tasks.
- Worker: `mcp-mail` on custom domain `https://mcp-mail.jonathanlafleur.ca/mcp`
  (`workers_dev: false`; account has no workers.dev subdomain). The ignored local
  `config.jsonc` pins this existing Worker; new installations default to `mcp-mail`.
- Account ID `b281a8f3dd3489583f9b0d2a28f7439b`, zone `jonathanlafleur.ca`
  (`f408022998470c343957cf65dd480b59`).
- The rename kept the existing KV namespace `imap-mcp-config` (binding `CONFIG`).
  The key is selected by `MAIL_CONFIG_KEY` (`mail.json:<sha256>`). Its JSON contains host/port
  settings and optional address metadata, never passwords or tokens.
- Secrets set: `IMAP_USERNAME`, `IMAP_PASSWORD`, `MCP_AUTH_TOKEN`.
  Enabling SMTP through full setup adds `SMTP_USERNAME` and `SMTP_PASSWORD`.
- Local `.env` (gitignored) holds `CF_TOKEN` + mail settings for operations.
- Bearer token: set during setup; value is write-only in Cloudflare. Never print
  or commit secret values. If lost, regenerate (`wrangler secret put
  MCP_AUTH_TOKEN`) and update the MCP client.

## Operate
- Install/deploy: `npm run setup` reads `config.jsonc`, creates or reuses KV, stores
  versioned mail settings, and deploys the Worker with its domain and secrets. It does not
  rewrite `wrangler.jsonc`. See README for credentials and options.
- Code-only redeploy: `npm run deploy`. Typecheck: `npm run typecheck`.
- Validate without deploying: `npm run setup -- --dry-run`.
- Connect a client: Streamable HTTP `https://mcp-mail.jonathanlafleur.ca/mcp` +
  `Authorization: Bearer <MCP_AUTH_TOKEN>`.
- `.dev.vars` for local secrets; seed local KV as described in README. The
  Worker never falls back to a default mail provider.

## Learnings

- Change the IMAP endpoint with full setup from the trusted local configuration.
  Editing KV directly cannot change where the Worker connects: it verifies the
  SHA-256 pin bound to the deployed version before sending credentials.
- Live verification after the hardening deploy: HTTP returns 400 before auth;
  HTTPS requires a bearer and serves MCP responses with HSTS and no-store.
  The current API token gets 403 reading the zone's scoped redirect and cache
  rules; do not change unrelated hostnames with zone-wide settings.

## Environment gotchas (Windows, sandboxed shell is PowerShell 5.1)
- `wrangler dev`/`deploy` BUNDLE locally and the sandbox blocks esbuild's parent
  directory walk → run them with escalated permissions. Pure-API commands
  (`kv …`, `secret put/list`) work sandboxed.
- Always set `$env:npm_config_cache` and `$env:XDG_CONFIG_HOME` to workspace-local
  dirs, and load `$env:CLOUDFLARE_API_TOKEN` from `.env` in-script (never paste
  secret values into commands).
- Egress proxy at `127.0.0.1:62831`: `curl.exe` fails TLS (exit 35) — use
  `node` with `$env:NODE_USE_ENV_PROXY='1'` for API/HTTPS calls.
- No `Invoke-WebRequest -SkipHttpErrorCheck` on PS 5.1; prefer `node` probes.
- Never pipe a long-lived server through `Select-Object -First` (kills it).
- Loopback to background sessions is unreachable across sessions — verify
  against the live deployment instead.

## Known issues
- A client once reported `403` from this server: the Worker's bearer gate
  returns `401`, `429`, or `503`, not `403` — it later
  resolved client-side. If it recurs, get the 403 response BODY: a Cloudflare
  HTML page means an edge block (zone has Browser Integrity Check ON), JSON
  means the client's own layer. API token lacks analytics scope, so Security
  Events can't be queried — use `wrangler tail` during a retry instead.
- Outlook/Microsoft 365 is password-auth-disabled (OAuth-only) — unsupported.
