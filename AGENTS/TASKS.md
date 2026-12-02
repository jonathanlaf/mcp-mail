# Project tasks

Do not deploy while an item below is open.

## Open

- [ ] Verify the hosted PR and security checks and Dependabot on GitHub after the workflows reach the default branch (`main`). Local checks passed; no branch was pushed or repository settings changed.
- [ ] Verify real Inbox placement using an authorized nonproduction sender and recipient test mailbox. Search the recipient's `INBOX` for the returned `Message-ID`. No live email was sent; `accepted_by_smtp` is not delivery confirmation.

## Completed locally

- [x] Add baseline tests before extracting shared tool registration and validation; commit the refactor separately (`2a2b34d`).
- [x] Add PR checks, independent CodeQL and dependency review, and Dependabot configuration. Document optional free AI review separately.
- [x] Add mandatory-TLS SMTP and a shared MIME formatter with separate sender and envelope fields, private Bcc, attachments, and threading metadata.
- [x] Add UID-based IMAP management, drafts, bounded raw and attachment retrieval, and folder management. Standard IMAP cannot delete only if empty atomically, so `delete_folder` refuses rather than potentially losing mail. No expunge tool is exposed.
- [x] Add sending, replies, and inline forwarding. Test success, rejection, and ambiguous SMTP acceptance without sending live email. Delivery Status Notifications are optional and not implemented.
- [x] Validate with typecheck, offline tests, npm audit, and actual Wrangler setup and release dry runs. The coverage suite reports 100% project line coverage.
- [x] Run the ultra-effort defensive review across the MCP tools, transports, settings, and workflows. Address findings and rerun the offline validations.
- [x] Add the production-release workflow with active KV pin and secret preservation. Test version selection and activation using a fake control plane and verify the real bundle with a credential-free dry run. No production resources were changed.
