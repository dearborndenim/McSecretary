---
paths:
  - "src/spine/**"
  - "src/memory/**"
  - "scripts/policy-*"
  - "scripts/apply-authority.sh"
  - "scripts/apply-authority.js"
---
# Spine, `AGENT_POLICY`, Built-In Hands & Operational Memory

## `AGENT_POLICY` Schema & Request Guards (`src/spine/agent-policy.ts`)
- **Default vs restricted:** Business agents with no `AGENT_POLICY` entry have full access (except
  `inbox_sweep_log`, `admin_read`, `os_snapshot`, which require an explicit policy entry). Keys
  starting with `RESTRICTED_PREFIXES` (`grok-`, `cs-agent-alerts`, `os-snapshot`, `runner`,
  `payroll-desk`) **must** have an entry or boot throws.
- **Entry fields (unknown fields at any depth stop boot):**
  - `propose`: `{hands, action_types}` exact lists (any `*` stops boot; omitted/null = no
    proposals).
  - `events`: `{post_types, drain_types, source_hand}` — `post_types`/`drain_types` allow exact
    strings or trailing-`*` prefix (never bare `*`; `/spine/events/pending` checks `drain_types`);
    `source_hand` is `self` (default) or `grok-<slug>` (never a keyed agent's name).
  - `hands_read`: `<= 20` unique `"<hand>:<path>"` entries under `/api/integration/`
    (`[A-Za-z0-9/_.-]`, `<= 128` chars, no `..`, `//`, `%`, `\`, or trailing `/`). Matches exact
    path or `/` child boundary (`/pos` allows `/pos/123`, never `/pos-drafts`); built-in
    `feedback` hand is refused here.
  - Booleans (default `false`): `hands_proxy`, `outcomes`, `brands`, `runs`, `files`,
    `inbox_sweep_log`, `admin_read`, `os_snapshot`, `memory_write`.
  - `rate`: `{events_per_hour?, proposals_per_hour?, files_per_hour?}` — sliding 1h caps
    (`events_per_hour` counts by `posted_by`; at least one of events/proposals required;
    `files_per_hour` defaults to 60).
- **Check order & status codes:** `outcomes`, `runs`, `hands_proxy` check before reading body;
  `proposals` & `events` check after JSON parse and before field validation; `drain`/`pending`
  check before reading/draining; rate limits run last
  (`403 {error:"policy: <agent> may not <verb> <thing>"}` vs `429`).
- **Hardcoded proposal guards (`SPINE_GUARDS` in `GET /spine/policy/self`):**
  - `cs-agent-alerts` (`src/spine/cs-agent-alerts.ts`): seeded at level 2 (`ensureInitialTrust`);
    only `cs-agent-alerts` may file `cs_agent_alert` (`email` hand, `@dearborndenim.com` to/cc
    only, no attachments, no `_executed` event).
  - `payroll-desk` (`src/spine/payroll-desk.ts`): seeded at level 2; only `payroll-desk` may file
    `payroll_timecard_notice`, `payroll_bonus_report`, `sewing_weekly_digest` (`POST /send` on
    `email` for `dearborn-denim`, `@dearborndenim.com` to/cc only, no `bcc`, no attachments).
- **Admin views (`admin_read: true`, `src/spine/admin-read.ts`):**
  `GET /spine/admin/{proposals,conversations,audit,trust}` redact secret-named JSON keys, bare 32+
  char tokens, Bearer/Basic/API/JWT patterns in text, and truncate strings >8,000 chars
  (`scripts/mcs-read.js` uses `grok-inbox`).
- **Policy scripts (`scripts/policy-*.sh`, `scripts/apply-authority.sh`):** Dry-run by default;
  `--set` checks live `GET /spine/policy/self` first so Railway env is never updated before the
  supporting code is deployed. Never print secret keys.

## Trust Resolution, Event Delivery & Proxies
- **Wildcard trust (`getTrustLevel`):** Exact `(agent, brand, action_type)` -> `(agent, brand, *)`
  -> `(*, brand, action_type)` -> `(*, brand, *)` -> `1`. `PINNED_ACTION_TYPES` always resolve to
  `1` (or `0` if explicitly `0`). Rejecting an effective level `>= 2` writes an exact row at `1`
  (`auto-demote`).
- **Acknowledged drain (`OP-20261215-010`):** Plain `/spine/events/drain` marks events delivered
  before sending the response. `GET /spine/events/drain?types=...&ack=1[&limit=1..100]` returns
  `{events, more, ack_required: true}` without marking delivered until
  `POST /spine/events/ack {"ids":[...]}` (callers dedupe by `task_id`). Optional `?brand=<slug>`
  filters by brand (`400` if malformed/repeated).
- **Per-consumer delivery (`spine_event_deliveries`):** Events with
  `id > spine_meta.delivery_cutover_id` deliver once per calling agent
  (`NEW_CONSUMER_BACKLOG_DAYS = 7` for first-time consumers of a type; in-process consumes with
  `drained_at` and no delivery row stay consumed globally). Hourly `Missed Delivery Check` alerts
  Chief (`grok_task_chief`, `kind: 'missed_delivery'`, never Telegram/briefing) once per
  `(event, consumer)` after 24h on `DELIVERY_CONSUMERS` (`design_sheet_executed`).
- **Hand proxy & `forward_brand`:** `GET /spine/hands/:hand/<path>?brand=<id>` streams `<= 8 MiB`
  (20s timeout, blocks `%2f`/`%2e`/origin escape). Brand configs may set
  `"forward_brand": "brand" | "brandSlug"` (enabled on `design-module` and `product-dev`),
  overriding that query param on GETs and appending it to proposal write URLs (proposal write
  `path` itself cannot contain `?`).
- **Wake hooks & files:** `SPINE_WAKE_HOOKS` POSTs `{"queued":"<type>","id":<id>}` (never payload,
  10s, no redirects) for external HTTP `POST /spine/events` only. `POST/GET /spine/files`
  (`<= 25 MB`, non-SVG images/PDF/CSV/XLSX/ZIP, 30d TTL, `nosniff`; restricted keys read only
  their own uploads).
- **Decision & execution events:** Executed proposals emit `<action_type>_executed` (suppressed
  for `notes` ending `_report|_warning|_alert|_flag` and for `users.id` staff filings;
  `sourcing_option` also emits `sourcing_options_executed`). `evidence.decision_events = true`
  emits `<action_type>_rejected`/`<action_type>_expired` to a single drainer. `markTextEdited`
  (`src/spine/edits.ts`) sets `body.edited = true` when editing `text` on `cs-desk` (or bodies
  already carrying `edited`).

## Built-In Hands, Chief Digest & Watchers
- **`notes`:**
  `{hand:'notes', method:'POST', path:'/note', body:{title<=120, summary<=2000, notify?<=600, details?}}`
  — zero HTTP; level-3 means silent archive.
- **`email` (`src/spine/email-hand.ts`):**
  `{hand:'email', method:'POST', path:'/send', body:{to, cc?, subject<=300, text<=20000, html?, attachments?<=5x4MB, rfq_id?, vendor_name?}}`
  — sends via `RFQ_MAILBOX`; `RFQ_FROM_ADDRESS` alias applies only to sourcing/RFQ requests; logs
  `rfq_messages`.
- **`graph` (`src/spine/graph-hand.ts`):** In-process admin chat only
  (`action_type === 'graph_dispatch'`, pinned level 1); re-validates `validateDispatchPlan`
  (`<=12` briefs, `<=10` contacts, `<=5` runs) and writes status + events in one `db.transaction`.
- **`feedback` (`src/spine/feedback-hand.ts`):** `action_type: 'design_feedback'` <->
  `hand: 'feedback'`; O_EXCL lock + atomic rename into
  `<FEEDBACK_DIR>/<to_agent>/feedback/<brand>/<prompt>.json` (deduped by `proposal_id`);
  `GET /spine/hands/feedback/<to_agent>/<prompt>?brand=<id>` restricted to `<to_agent>` 's own
  bearer.
- **`sample_approval` (`src/spine/sample-approval.ts`):** Pinned level 1 on `design-module`
  `POST /api/techpacks/<id>/proven`; `Approve` sends `verdict:'approved'`, `Reject` rewrites
  `verdict:'rejected'` (`approved_with_edit`) and executes; `Edit: fail_notes=...` folds into
  `{verdict:'rejected', notes}`; emits `sample_approval_executed`.
- **Chief Digest (`src/spine/chief-digest.ts`, `0 7,12,17 * * *`, `CHIEF_DIGEST_MODE`):** Bundles
  pending `email` proposals (`p-<id>`) + newest 25 Outlook Drafts (`o-<24hex>` across Rob's 2
  mailboxes + `gina@`), masks bank account/routing numbers (`src/spine/mask-bank.ts`, leaving
  invoice/payout/ref IDs intact), DMs 4-digit approve code to Robert (`code_hash` SHA-256 only; 3
  bad codes lock digest). `chief_draft_decision` accepted **only** from `grok-chief-approvals`;
  Outlook sends verify `changeKey`, cap at 10 `/send` attempts/Chicago day, and treat
  5xx/no-response as `"may have gone out; check Sent Items"`.
- **Feed Watch (`:40`, `FEED_WATCH`):** Polls hands' `GET /api/integration/feeds`; weekly feeds
  (`>= 168h`) go stale `expected + 24h` (shorter feeds `2x + 1h`); `unreachable` after 2
  consecutive failures; alerts Chief once per bad spell (`feed_down`); `GET /spine/feeds` open to
  any spine key.
- **Vendor requests & OS Watch:** `ap_new_vendor_request` (`nv-<12 hex>`) converts atomically on
  insert to a drained event + `grok_task_chief` `robert_todo` (`24h` reminder cooldown).
  `os_snapshot` (`POST /spine/os/snapshot` `<= 1 MiB`, `30/hr`, thinned after 1h, 7d retention)
  drives `OS Watch` (`*/5`: alerts Chief once after 15m silence only after this process has
  watched 15m and seen `>= 1` snapshot).

## Operational Working Memory (`src/memory/`)
- **Tables & mutations:** `ops_meta` (`rev`), `ops_goals`, `ops_threads`, `ops_actions`
  (`uq_ops_actions_open_dedupe`), `ops_facts` + `ops_fact_versions`, `ops_events`,
  `ops_resolutions`. Mutations (`upsert_goal|thread|action|fact`, `complete_action`,
  `lease_action`, `verify_fact`, `tombstone_fact`, `resolve_item`) increment `rev` atomically.
- **Authority & Anti-Echo:** Trusted Mac-mini keys (`policy === null`, `os_snapshot`,
  `memory_write`, or `grok-inbox` with `admin_read`) may pass explicit `actor`; Grok cloud bot
  keys clamp `actor` to `bot:<agent>` and cap authority (`staff_verified` for
  `grok-frank`/`grok-chip`, `agent_inferred` otherwise). Enforce `CANONICAL_ANTI_ECHO_RULES` (HTTP
  200 is the receipt; never reply to `terminal: true`/`expects_reply: false`).
