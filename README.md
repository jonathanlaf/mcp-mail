# mcp-mail

An MCP (Model Context Protocol) server on Cloudflare Workers for mail providers
that support IMAP over TLS with a password or app password. Optional SMTP
submission uses separately configured credentials. The Worker verifies
that its KV settings match a fingerprint pinned to the deployment before it
authenticates using Worker secrets. The AI client
connects through Streamable HTTP and never receives the mail credentials.

```
AI client (Muse, Claude, …)
        │  HTTPS + Bearer token (MCP_AUTH_TOKEN)
        ▼
Cloudflare Worker
  │  secrets: IMAP_USERNAME, IMAP_PASSWORD, MCP_AUTH_TOKEN
  │  KV:      CONFIG (non-secret connection settings)
        │  IMAP over TLS to your provider
        ▼
Your IMAP server
```

## Tools

| Tool | What it does |
|---|---|
| `list_emails` | Newest emails in a folder (headers only), optionally unread-only |
| `search_emails` | Search by from/to/subject/body/text/date/read/flagged |
| `read_email` | Parsed message by UID (2 MiB source limit; body truncated; small attachments optional) |
| `list_folders` | Available mailboxes |
| `mailbox_status` | Message counts for a folder |
| `mark_email` | Mark read/unread, star/unstar by UID |
| `copy_email`, `move_email` | Copy or move by UID to an existing folder; move requires native UID MOVE |
| `save_draft` | Append an unsent message to a specified drafts folder |
| `set_email_flags` | Add or remove Seen, Answered, Flagged, or Draft without replacing other flags |
| `mark_deleted`, `undelete_email` | Toggle the Deleted flag without expunging |
| `get_raw_email` | Original RFC 5322 bytes as base64, up to 2 MiB before encoding |
| `download_attachment` | List attachment indices or return one MIME-decoded attachment as base64, up to 1 MiB from a message up to 2 MiB |
| `create_folder`, `rename_folder` | Create or rename a mailbox |
| `delete_folder` | Refuses deletion: standard IMAP cannot ensure a folder is still empty when it is deleted |
| `send_email`, `reply_email`, `forward_email` | Submit new mail, threaded replies, or plain-text inline forwards via configured SMTP |

The bearer token authorizes every tool. For copy, move, or flag changes, supply
`uidValidity` from `mailbox_status` when using a previously recorded UID: the
Worker then refuses if the mailbox generation changed. There is no expunge tool.
`delete_folder` always rejects `INBOX`, never deletes recursively, and never sends
`DELETE` after a separate emptiness check. Even messages marked `Deleted` count
as messages, and another client or a new delivery can race an emptiness check.

Sending and drafts accept `from`, optional `sender` and `replyTo`, and `to`,
`cc`, `bcc` arrays of `{ address, name? }` objects. The separate optional
`envelopeFrom` defaults to `from.address`, not `sender`. Use ASCII addresses
(punycode for international domains); names, subject, and filenames can be
Unicode. The formatter handles plain text and HTML, at most 50 distinct
recipients, and at most five attachments totaling 5 MiB decoded. Each attachment
uses `{ filename, contentBase64, contentType? }`. `text` and `html` each allow
256 Ki UTF-16 code units. SMTP submits Bcc recipients in the envelope only;
the Bcc header is retained only in the mailbox copy of an unsent draft.

Replies use the original `Reply-To`, or `From` if no `Reply-To` exists. They
preserve available threading IDs and do not add the original To/Cc/Bcc.
Inline forwards quote up to 64 Ki characters of the original text, but do not
include original attachments. SMTP returns `accepted_by_smtp` only after the
server accepts the message. This is not delivery or Inbox confirmation. If the
connection drops after data transfer starts, `smtp_acceptance_unknown` includes
the generated Message-ID; check before retrying to avoid duplicate mail. For
actual Inbox placement, search for the returned Message-ID in `INBOX` of an
authorized recipient test mailbox. No Delivery Status Notifications are requested.

## Install on Cloudflare

1. Install dependencies with `npm ci` (Node.js 22.12+).
2. Authenticate with `npx wrangler login`, or set `CLOUDFLARE_API_TOKEN` using the
   [Edit Cloudflare Workers token template](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/#api-token).
   Scope the token to the account and the zone you want to deploy to.
3. Copy `config.example.jsonc` to `config.jsonc` (`Copy-Item` in PowerShell, `cp`
   on macOS/Linux). Fill in the Worker name, hostname, and IMAP settings. Supply
   your mail password and a random MCP bearer token in the ignored local
   config or via the environment variables below. Generate the token in a
   password manager or secret store (32 random bytes, encoded as base64url without
   padding). Never print the token or put it in a command argument.
4. Run `npm run setup` from a terminal. It creates or reuses the KV namespace,
   writes the mail settings, binds the namespace as `CONFIG`, and deploys the Worker
   with its secrets. Cloudflare attaches the
   [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
   as part of deployment and provisions DNS and TLS. Choose an unused hostname
   in an active Cloudflare zone in the same account, or the hostname already
   attached to this same Worker.

If PowerShell blocks the npm script shim, use `npm.cmd` and `npx.cmd` instead.

Use the endpoint printed by setup (for example, `https://mcp-mail.example.com/mcp`)
in your Streamable HTTP client, with `Authorization: Bearer <MCP_AUTH_TOKEN>`.
Use your client's secret store or environment-variable expansion. For [Claude
Code](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson),
inject `MCP_MAIL_CLIENT_TOKEN` from your secret store into the client's process
and reference it in `.mcp.json`:

```json
{
  "mcpServers": {
    "mcp-mail": {
      "type": "http",
      "url": "https://mcp-mail.example.com/mcp",
      "headers": { "Authorization": "Bearer ${MCP_MAIL_CLIENT_TOKEN}" }
    }
  }
}
```

## Configuration (`config.jsonc`)

| Key | Required | Meaning |
|---|---|---|
| `workerName` | No | Cloudflare Worker name. Default: `mcp-mail`. Use a different name for a separate installation in the same account. |
| `accountId` | If needed | Cloudflare account ID. Set it if Wrangler cannot infer the account, or use `CLOUDFLARE_ACCOUNT_ID`. |
| `customDomain` | No | Bare hostname, e.g. `mcp-mail.example.com`. Omit to use an already registered `workers.dev` subdomain. |
| `namespace` | No | KV namespace title. Default: `<worker-name>-config`. |
| `imap.host` | Yes | IMAP hostname. |
| `imap.port` | Yes | `993` = implicit TLS; other ports must support STARTTLS (e.g. `143`). |
| `imap.username` | Yes | Login: full address or account name, as your provider expects. Also installed as the `IMAP_USERNAME` secret. |
| `imap.password` | Yes, or env | Mail or app password. Override with `SETUP_IMAP_PASSWORD`. |
| `mcpAuthToken` | Yes, or env | Random base64url bearer token, 32–128 characters without padding. Override with `SETUP_MCP_TOKEN`. Keep it unchanged unless you intend to rotate it. |
| `smtp.host`/`smtp.port` | For SMTP | Submission endpoint; recommended ports 465 with implicit TLS or 587 with STARTTLS. |
| `smtp.tls` | For SMTP | `implicit` or `starttls`. STARTTLS is mandatory when selected, with no plaintext fallback. Omit to leave sending disabled (including old SMTP metadata-only configurations). |
| `smtp.username` / `smtp.password` | For SMTP | Password or app password via advertised `AUTH PLAIN` or `AUTH LOGIN` after TLS; no OAuth or anonymous submission. Override with `SETUP_SMTP_USERNAME` and `SETUP_SMTP_PASSWORD`. |
| `address` | No | Display address recorded with the config. |

Provider examples (username/password rules vary — check your provider):

| Provider | Host | Port | Auth note |
|---|---|---|---|
| iCloud | `imap.mail.me.com` | 993 | App-specific password from account.apple.com; Apple ID password never works |
| Gmail | `imap.gmail.com` | 993 | App password (requires 2-Step Verification + IMAP enabled) |
| Fastmail | `imap.fastmail.com` | 993 | App password |
| Yahoo | `imap.mail.yahoo.com` | 993 | App password |
| Outlook / Microsoft 365 | `outlook.office365.com` | 993 | Password auth is disabled by Microsoft (OAuth-only) — not supported |

## Update or check an installation

If your existing Worker has a different name from the current default, set
`workerName` explicitly in your local config before running setup or deploy.

- **Change settings or rotate credentials:** edit the local config and re-run
  `npm run setup`. The same Worker name and namespace update the existing
  installation. Update the MCP client if you change its bearer token.
- **Deploy code without changing KV or secrets:** run `npm run deploy` after the
  first successful setup with version-pinned KV. It reads the Worker name and
  route from your config, but keeps the active version's mail settings and
  secrets. For an older deployment that used the unpinned `mail.json` key,
  run full setup once using the trusted provider settings and existing secrets.
- **Update optional mail metadata without rotating secrets:** run
  `npm run setup -- --skip-secrets` on a configured Worker. Enabling or
  disabling SMTP, changing either active endpoint, or changing SMTP TLS mode
  requires full setup.
- **Validate without changing Cloudflare:** run `npm run setup -- --dry-run` to
  validate the non-secret settings and build the Worker locally.

Setup reads `config.jsonc` (or `config.json`) by default. Both setup and deploy
accept `-- --config <path>` and `-- --namespace <title>`. Keep any alternate
config that contains credentials out of version control. Custom domain deployment
requires a terminal so Wrangler can ask before replacing a conflicting DNS record
or another Worker's custom domain.

For existing installations, setup also recognizes `CF_TOKEN`, `IMAP_PASSWORD`,
and `MCP_BEARER_TOKEN` in the ignored local `.env`. The Worker credentials
are never placed in KV or printed. Setup does not rewrite `wrangler.jsonc`.
Each deployed Worker version pins a content-addressed KV key and verifies the
contents before opening IMAP or SMTP. An incomplete setup does not change the mail host
of a running version. Editing or replacing a pinned value in KV cannot redirect
the Worker; make settings changes through setup instead.

## Security notes

- The Worker accepts HTTPS only. HTTPS responses include HSTS; MCP responses
  also opt out of storage with `Cache-Control: private, no-store`.
  For a custom domain, add a [hostname-scoped HTTP-to-HTTPS redirect](https://developers.cloudflare.com/rules/url-forwarding/)
  and a [cache-bypass rule](https://developers.cloudflare.com/cache/how-to/cache-rules/)
  for that hostname's `/mcp` path at the Cloudflare edge. Always configure clients
  with the HTTPS URL: redirecting cannot protect a token already sent over HTTP.
- Missing or invalid bearer configuration fails closed with 503. Missing or
  wrong tokens return 401 until the Worker rate limiter begins responding with
  429 for that source (20 failed requests per minute per Cloudflare location).
- A missing or invalid pinned KV value prevents an IMAP connection. The Worker
  rejects IMAP input containing NUL or line breaks, and never forwards raw
  upstream errors. The IMAP password goes only to the configured provider over TLS.
- Responses are size-capped (bodies truncated, attachments ≤ 100 KB inlined, max 5)
  in `read_email`. Use the dedicated size-limited raw and attachment tools when
  the original bytes or a single larger attachment are needed.

## Pull request checks and releases

GitHub Actions runs typecheck, test doubles, and a credential-free release
bundle dry run on PRs to `main`. CodeQL and dependency review run independently
on every PR; Dependabot tracks npm and Actions on the default branch.
[CodeRabbit's free public-repository plan](https://www.coderabbit.ai/pricing#faq)
is an optional AI review pilot. [Qodo](https://www.qodo.ai/solutions/open-source/)
offers an open-source program by application, and
[Copilot Free does not include GitHub PR review](https://docs.github.com/en/copilot/concepts/agent-capabilities/agent-powered-workflows-and-operations/code-review).
None of these services is installed or required by the security jobs.

To enable release CI, use `main` as the protected GitHub default branch. Restrict
the `production` environment to deployments from the `main` branch only (no tag
rules). Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_WORKER_NAME` as environment
variables. Add a dedicated Cloudflare API token as the `CLOUDFLARE_API_TOKEN`
environment secret. Give it [Editor access to the existing Worker](https://developers.cloudflare.com/workers/authorization/workers/);
code-only releases don't need permission to change routes or write KV. Restrict
creation and changes to production release tags. Only
a published release that is neither a draft nor a prerelease and points to a
commit on `main` can trigger production deployment. The release event's workflow
has no production credentials; the verifier on `main` checks the live GitHub
release metadata, tag, and ancestry before checking out the release commit.
If you keep an optional local `AGENTS/TASKS.md`, open checkboxes in that file
block deployment through the local scripts. Git ignores the file, so GitHub
Actions cannot see your local copy. Dry runs remain available.

The release helper uploads a code-only version carrying the active KV pin and
existing secrets, then activates that version without changing routes or KV.
It requires the active version to be the newest and checks again before changing
traffic. Keep other Cloudflare deployments and settings changes outside a release
run; these checks cannot make the Cloudflare API's last check and deployment
atomic. If activation cannot be confirmed, inspect the reported version and the
active deployment before retrying. An older active version with a newer staged
one needs operator resolution; the release does not automatically adopt it.

Run `node --experimental-strip-types scripts/release.ts --dry-run` to validate
the release bundle without a production token or changes to Cloudflare.

## Local development

```powershell
Copy-Item .dev.vars.example .dev.vars   # fill in (never commit this file)
Set-Content -Encoding Ascii .wrangler-local-mail.json '{"imapHost":"imap.example.com","imapPort":993}'
$mailConfigKey = 'mail.json:' + (Get-FileHash .wrangler-local-mail.json).Hash.ToLowerInvariant()
npx wrangler kv key put $mailConfigKey --binding CONFIG --local --path .wrangler-local-mail.json
```

Substitute your IMAP host and port before hashing and seeding the local KV.
Copy the value of `$mailConfigKey` into `MAIL_CONFIG_KEY` in your local
`.dev.vars` file, then run `npm run dev`. Connect through the HTTPS URL printed
by Wrangler, using a client that trusts its local certificate. This does not
write to production KV.

## Pre-commit instruction check

After installing the project dependencies, enable the blocking check with Git
2.55 or later and a signed-in Codex CLI on your PATH. This adds a second hook
without replacing an existing pre-commit hook:

```sh
git config --local hook.mcp-mail-instructions.command "node scripts/check-staged-instructions.mjs"
git config --local hook.mcp-mail-instructions.event pre-commit
```

For staged source and project configuration changes, the hook sends the staged
patch and staged instruction files to Codex. It checks root and nested
`AGENTS.md`/`AGENTS.override.md`, Markdown in `AGENTS/`, `INSTRUCTIONS.md`,
`*.instructions.md`, README and contributing guides, and common assistant rule
files. For a custom rule
file, mark it in the staged `.gitattributes`, for example
`docs/project-rules.md review-instructions`. Unstaged edits and ignored mail
credentials are not included. The hook prints the conflicting change and quotes
the rule it violates. It also blocks if Codex cannot complete the review.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `401 Unauthorized` | Wrong/missing `Authorization: Bearer` header |
| `429 Too many authentication attempts` | Wait for the rate-limit window, then retry with the correct token |
| `503 MCP service is not configured` | Missing or invalid bearer configuration — run setup with a strong token, or fill in `.dev.vars` for local development |
| `IMAP configuration is missing or invalid` | Check the Worker secrets and pinned KV key; if setup just finished, allow time for KV propagation |
| `The IMAP operation failed` | Check the provider's hostname, supported TLS mode, username and app password; upstream errors are not returned to clients |
| `You need to register a workers.dev subdomain` | Set `customDomain` or register the subdomain in the dashboard, then re-run setup |
| Sockets/entitlement error | Outbound TCP (`cloudflare:sockets`) may need Workers Paid on some accounts |
| Timeouts on huge folders | Narrow with `search_emails` / smaller `count` |

## Project layout

Run `npm run typecheck`, `npm test`, and `npm run test:coverage`. Setup runs
directly on Node.js 22.12+; the test doubles use module hooks available on Node.js
22.15+ (CI uses Node.js 24).

| Path | Purpose |
|---|---|
| `src/index.ts` | Worker entry: routing + bearer auth + MCP handler |
| `src/config/` | Worker bindings, shared mail settings, credential validation, and pinned KV loading |
| `src/imap/` | `transport.ts` manages IMAP connections; `commands.ts` groups mailbox operations and bounded retrieval |
| `src/mcp/` | MCP server, tool schemas, and handlers |
| `src/message/` | MIME formatting and parsing, message previews, and attachment summaries |
| `src/smtp/` | `transport.ts` manages TLS sockets and reply framing; `commands.ts` handles authentication and submission |
| `scripts/setup.ts` | Installer CLI (config file → KV + secrets + Worker deployment) |
| `scripts/settings.ts`, `scripts/wrangler.ts`, `scripts/release.ts` | Setup settings, Wrangler commands, and code-only release |
| `config.example.jsonc` | Documented config template |
| `wrangler.jsonc` | Base Worker configuration and local KV binding |
