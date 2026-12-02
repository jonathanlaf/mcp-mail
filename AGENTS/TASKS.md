# Project tasks

## 1. Add baseline tests and reorganize modules

- Cover the existing MCP tools and setup behavior before moving files.
- Organize the code into clearer modules without changing the public API or behavior. Keep shared types, validators, and transport code reusable.
- Run type checks, tests, and the Wrangler dry run. Commit the refactor separately without a standalone code review.

## 2. Set up pull request checks

- Run type checks and tests on PRs targeting `main`. Use test doubles so CI never sends email or changes a real mailbox.
- Run security checks on every PR. Evaluate free AI review options for a public repository separately; AI feedback should not be a prerequisite for the security checks.
- Enable Dependabot after the PR checks are in place.

## 3. Build SMTP transport and shared message formatting

- Specify the supported TLS and authentication modes before implementing the SMTP connection.
- Support `From`, `Sender`, `Reply-To`, `To`, `Cc`, `Bcc`, plain text, HTML, and attachments.
- Keep `Sender` separate from `From` and the SMTP envelope sender. Deliver to `Bcc` recipients without exposing them in delivered message headers.
- Generate `Message-ID` and support `In-Reply-To` and `References` for threading. Reuse the formatter for sending and saving drafts.

## 4. Add IMAP tools

- **Messages:** `copy_email`, `move_email`, `save_draft`, `set_email_flags`, `mark_deleted`, `undelete_email`.
- **Retrieval:** `download_attachment`, `get_raw_email`. Document and test size limits.
- **Folders:** `create_folder`, `rename_folder`, `delete_folder`. Add the folder-management commands missing from the current IMAP library.
- Save drafts through IMAP without sending. Marking and unmarking deletion only changes the message flag; do not expose an expunge tool.
- Delete only empty folders. Reject `INBOX` regardless of capitalization; never delete recursively. Refuse deletion if emptiness cannot be ensured, including if mail can arrive between the check and deletion. Messages marked deleted still count as messages.

## 5. Add sending, replies, and forwarding

- Expose `send_email`, `reply_email`, and `forward_email` through the shared formatter and SMTP transport.
- Replies honor the original `Reply-To` (fall back to `From`) and set threading headers. Start with inline forwarding; reply-all and forwarding as an attachment are out of scope for the first pass.
- Report successful submission as `accepted_by_smtp`, not confirmed delivery. As an optional follow-up, request Delivery Status Notifications when supported and report the result per recipient. No report means unknown, and a delivery report does not prove Inbox placement or that the message was read.
- Verify actual Inbox placement only with an authorized test mailbox by searching its `INBOX` for the sent `Message-ID`.

## 6. Complete coverage and review

- Add tests alongside each feature, including successful calls, validation, authorization, and transport failures. Target 100% project-code line coverage and explicitly test the safety-critical branches.
- Run a full code review at ultra effort, including security review and checks of every MCP tool path. Fix findings, rerun checks, and commit.

## 7. Automate release deployment

- Add a GitHub Actions workflow to deploy the Cloudflare Worker when a production release is published, excluding drafts and prereleases.
- Verify the release workflow without changing production first. The code-only deployment must preserve the existing Worker route, pinned settings, and secrets.
