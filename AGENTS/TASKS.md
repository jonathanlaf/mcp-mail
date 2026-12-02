# Project tasks

Do not deploy while an item below is open.

## Open

- [ ] Revoke the exposed Cloudflare deployment token and add a fresh `CLOUDFLARE_API_TOKEN` as a GitHub `production` environment secret. The plaintext environment variable was removed; release deployment remains on hold until the replacement is confirmed.

## Completed

- [x] Verify the hosted typecheck, tests, release dry run, CodeQL, and dependency review on [PR #1](https://github.com/jonathanlaf/mcp-mail/pull/1). Confirm GitHub has the Dependabot configuration on `main` and security updates are enabled and unpaused. No scheduled version-update run was observed.
- [x] Verify Inbox placement in disposable nonproduction mailboxes: invoke the Worker entry point with a loopback TLS socket adapter, submit one message to GreenMail, then find its exact `Message-ID` in the recipient's `INBOX` over TLS IMAP. No production mailbox was used.
- [x] Add baseline tests before extracting shared tool registration and validation; commit the refactor separately (`2a2b34d`).
- [x] Add PR checks, independent CodeQL and dependency review, and Dependabot configuration. Document optional free AI review separately.
- [x] Add mandatory-TLS SMTP and a shared MIME formatter with separate sender and envelope fields, private Bcc, attachments, and threading metadata.
- [x] Add UID-based IMAP management, drafts, bounded raw and attachment retrieval, and folder management. Standard IMAP cannot delete only if empty atomically, so `delete_folder` refuses rather than potentially losing mail. No expunge tool is exposed.
- [x] Add sending, replies, and inline forwarding. Test success, rejection, and ambiguous SMTP acceptance without sending live email. Delivery Status Notifications are optional and not implemented.
- [x] Validate with typecheck, offline tests, npm audit, and actual Wrangler setup and release dry runs. The coverage suite reports 100% project line coverage.
- [x] Run the ultra-effort defensive review across the MCP tools, transports, settings, and workflows. Address findings and rerun the offline validations.
- [x] Add the production-release workflow with active KV pin and secret preservation. Test version selection and activation using a fake control plane and verify the real bundle with a credential-free dry run. No production resources were changed.
