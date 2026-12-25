---
paths:
  - "src/email/**"
  - "src/triage*"
  - "src/briefing/**"
---
# Email, RFQ Intake, Inbox Sweep & Morning Briefing Rules

## RFQ Outbound & Reply Intake (`src/email/rfq-*`, `src/db/rfq-queries.ts`)
- **Single intake entry point:** `intakeRfqRepliesFrom` (`src/email/rfq-intake.ts`) is shared by
  the 30-min Email Scan (`includeBody: true` on `fetchRecentEmails`), 5 AM `runTriage`, and admin
  `scan rfq` (72h window). Never create a second recognition/filing path.
- **Vendor attribution at send time (NEVER reply `senderName`):** `sendHandEmail` records
  `vendor_name` on `rfq_messages` from the proposal's `body.vendor_name`, falling back to
  title-cased recipient domain (`deriveVendorNameFromDomain`); `evidence.vendor` is saved as
  `vendor_slug` for traceability only. `vendorNameFor` always files quotes under the matched
  outbound row's `vendor_name`.
- **Reply recognition (`matchRfqReply`):** Subject/preview tag `[DD-RFQ-<id>]` (`id` allows `.`,
  `_`, `+`, `-`) wins. The 60-day sender-domain fallback **never** fires on `resolveOwnDomains`
  (`RFQ_MAILBOX`, `RFQ_FROM_ADDRESS`, `RFQ_OWN_DOMAINS` default `dearborndenim.com`), and for
  external domains requires either an unresolved tag or matching `conversation_id`.
- **Idempotency (`rfq_replies`):** Keyed on inbound Graph `message.id` — **never Graph `move` an
  RFQ reply** (re-IDs the message and double-files quotes). A thrown handler error (DB lock,
  `product-dev` 5xx) deliberately leaves `rfq_replies` unwritten so the next scan retries;
  unparsed/OOO/rejected replies write the row and file a level-1 `rfq_reply_unparsed` `notes` card
  so nothing vanishes silently.
- **Filing, swatches & acknowledgement:** Haiku strict JSON (`RFQ_EXTRACTION_OUTPUT_FORMAT`; never
  invents missing fields; options without `style_number` dropped) ->
  `POST {PRODUCT_DEV_URL}/api/integration/vendor-quotes` per option x intent (caps: 10 options x 5
  intents, 20 quotes total). Non-inline image/PDF attachments (`<= 8` files, `<= 10 MB`) save to
  `RFQ_FILES_DIR` (`/data/rfq-files`) at unauthenticated capability URL
  `GET /files/rfq/<32-hex>/<name>` (skipped if `PUBLIC_BASE_URL`/`BASE_URL` unset). When
  `filed > 0`, emits urgent `vendor_quote_received` and sends one plain-text thread
  acknowledgement (`rfq_messages.ack_message_id` idempotency guard).

## Inbox Sweep, Accounting Feed & Inbox Report (`src/email/inbox-sweep*`, `inbox-report.ts`)
- **Mode & watermark:** `Inbox Sweep` (`*/15 * * * *` over `OUTLOOK_USER_EMAIL_1`/`_2`), gated by
  `INBOX_SWEEP_MODE = off | shadow | live`. Reads Inbox since `inbox_sweep_state` watermark (cap
  50, oldest first), skipping IDs in `inbox_sweep_log`. Moves strictly via
  `ensureFolder`/`moveToFolder` — zero delete/send/reply/forward.
- **Deterministic & protected sender rules:**
  1. RFQ replies -> **never moved**.
  2. DMARC -> `DMARC Reports`; automated non-company/non-Gina senders seen `>= 2x` ->
     `McMillan Manufacturing Reports`; `gina@`/`purchasing@` copies where Rob is not in `To` ->
     `Archive`.
  3. **Staff/vendor/customer protection (`keepSenderReason`):** Company domains, `VENDOR_DOMAINS`
     (Sourcing registry + Vermont Flannel, USA Brands, Culture Studio, EasyPost + subdomains), and
     `rfq_messages` vendor domains are **never** moved to `fyi`/`promotions`/`junk`/`handoff`
     (handoff events still fire while keeping the email in Inbox; automated senders and calendar
     replies excluded).
  4. **Batch Sonnet classification & 2-pass `Sweep Junk`:** Confidence `< 0.8`, `urgent_today`,
     and unowned handoffs stay in Inbox; batch parse/refusal errors split to single-message calls
     (`lane: 'error'` stays in Inbox). `junk`/`phishing` require a **second single-message
     agreeing pass** (prompt-injection guard) and move to **`Sweep Junk`** (never auto-purged
     `Junk Email`); `isProtectedSender` (`.gov`/bank/payment) stays in Inbox unless `gov_bid` or
     2-pass `phishing`.
- **One-click unsubscribe (`unsubscribeEligible`):** Only `promotions` lane with RFC 8058
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click` + public `https` URI (never `mailto:`, body
  links, or private IPs), outside protected/company/`VENDOR_DOMAINS`/known correspondents, and
  only when engagement checks across Rob's 2 mailboxes + `gina@` Sent Items/read mail succeed with
  zero hits (note: `kanban-purchaser` has no vendor-list endpoint, so Gina's Sent Items check is
  load-bearing). Single POST **without** Graph bearer, no redirects.
- **Accounting Document Feed (`INBOX_SWEEP_ACCOUNTING = off | on`):** Adds leniently parsed
  `accounting` metadata (`parseSweepAccounting`) plus deterministic `quickbooksPaymentReceived`
  pre-rule (`Payment received: Invoice #N-(Customer)`, verifying body `Invoice no. M == N` and
  extracting `Amount: $X` or `$X` right before `"Payment has been received"`). Drops
  junk/phishing/promotions and confidence `< 0.6`; in `live` mode posts `accounting_document`
  (`source_hand: 'inbox-sweep'`) at most once per `mailbox + message_id` for `quickbooks-sync` to
  drain (`scripts/policy-accounting-documents.sh`).
- **Triage & Inbox Report coordination:** 5 AM `fetchUnreadOutlookEmails` excludes
  `SWEEP_MANAGED_FOLDER_NAMES` (`Promotions`, `DMARC Reports`, `McMillan Manufacturing Reports`,
  `Gov Bids`, `Sweep Junk`, `Archive`, `Junk Email`). Weekday `Inbox Report` (`0 7,12,17 * * 1-5`
  CT, `INBOX_REPORT_MODE`) is strictly read-only, withholds 9+ digit runs, records
  `inbox_report_log` per slot, and posts `notify` (`audience: 'for_rob'`) to `grok_task_chief`.

## Morning Briefing Sections (`src/briefing/**`, `src/triage.ts`)
- **Graceful section loaders (any error -> `null` -> section omitted, never crash briefing):**
  - `agent_actions` (`src/briefing/agent-actions.ts`): admin-only 24h window using
    `COALESCE(decided_at, created_at)` (`proposals` has **no** `executed_at` column); sole surface
    for silent level-3 executions (`executed_silent`).
  - `grok_bots` (`src/briefing/grok-bots.ts`): admin-only newest `grok_digest` from `grok-inbox`
    (`consumeGrokDigests` drains **only** `grok-inbox` keys so rogue keys trip stale-event
    warnings); counts use explicit `counts.date` (never `"today"`), values are flattened/truncated
    inside `END GROK BOTS` untrusted framing, and `generateBriefing` sanitizes lone UTF-16
    surrogates (`src/briefing/well-formed.ts`) to prevent Anthropic 400s.
  - `cash` (`src/briefing/cash.ts`): reads `quickbooks-sync` (`finance-week`, `cash-forecast` with
    `URGENT:` when `< floor` within 28d, `loans`, `unassigned`) for `BRIEFING_CASH_USERS` (default
    `robert-mcmillan`).
- **Preferences & audit:** Per-user `briefing_sections_json` honors stored array order (`NULL` =
  full default order); writes via `/briefing-sections` log to `briefing_sections_audit` (90d
  auto-prune via `BRIEFING_AUDIT_RETENTION_DAYS`) for the 7 AM Briefing Audit Digest;
  `/briefing-preview` overrides sections in-memory without persisting.
