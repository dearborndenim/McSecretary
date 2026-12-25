# McSecretary

Multi-user AI secretary, agent-graph Spine inbox, Operational Working Memory
store, staff action router, Company OS MCP (`/os/mcp`), and Executive Report Card
(`/board`, `/board/tv/<token>`) for Dearborn Denim & MMI.

## Stack & Deployment
- **Runtime:** TypeScript (strict), Node.js, SQLite (`better-sqlite3` on Railway
  `/data` volume), Grammy (single Telegram bot routed by `chat_id -> user_id`),
  Microsoft Graph (single Azure AD app, admin-consented client credentials).
- **Models:** `@anthropic-ai/sdk` hardcoded per call site (Haiku for per-email
  classifier, cleanup scan, and RFQ extraction; Sonnet for chat, email scan, inbox
  sweep, morning briefing, and reflection — grep `model:` for pins).
- **Deploy:** Persistent Railway service (Nixpacks); **auto-deploys from GitHub
  `main`**.
- **PID-1 Start Command (CRITICAL):** `node --import tsx src/index.ts`
  (`npm start` and `railway.json` `startCommand`). **NEVER** wrap `node` in `npm`
  or `npx` — `npm` swallows Railway's `SIGTERM` before `createShutdown`
  (`src/shutdown.ts`) runs, marking every replaced deployment failed.

## Commands & Test Traps
```bash
node --import tsx src/index.ts     # run service (Telegram bot + HTTP + cron scheduler)
npx vitest run                     # run test suite once
git checkout -- data/journal       # MANDATORY right after vitest (see Git trap below)
npm run typecheck                  # tsc --noEmit over src/
npx tsx src/admin.ts <cmd>         # add-user | add-email | set-grants | set-location | set-language | promote | os-connector-revoke
```
- **Git trap after `npx vitest run`:** Running tests rewrites tracked
  `data/journal/secretary/master-*.md`. **NEVER run `git add -A`**; always run
  `git checkout -- data/journal` first.
- **Known test baseline:** 5 tests in
  `tests/briefing/briefing-ux-polish-4.test.ts` fail on every run (audit fixtures
  stamped `2026-04-25`, outside the 90-day retention window).

## Core Architecture & Security Invariants

### Microsoft Graph & Read-Only GitHub
- **Graph helpers (`src/auth/graph-base.ts`):** Always import `GRAPH_BASE`,
  `lazyGraphToken()`, and `defaultOutlookMailbox()` (no load-time Azure env needed
  in tests), and sanitize **every** interpolated Graph URL path segment with
  `graphSegment()` to block `/` and `..` traversal.
- **GitHub is strictly read-only:** Only `read_project_status` and `list_projects`
  exist (`EMPIRE_TOOL_DEFINITIONS` in `src/empire/tools.ts`, pinned by
  `tests/empire/tools.test.ts` and `tests/tools-definitions.test.ts`;
  `GITHUB_TOKEN` needs read scope only; `DISABLE_OVERNIGHT_DEV_SECTION=1` skips
  retired `NIGHTLY_PLAN.md` reads).
- **Zero code execution:** Never add a GitHub write helper, repo-editing tool, or
  `NIGHTLY_PLAN.md` writer. **Zero `child_process` imports anywhere in `src/`**,
  and no tool spawns processes or dispatches builds (`HARD LIMITS` in
  `src/chat-prompt.ts`, pinned by `tests/chat-prompt.test.ts`).

### Spine Auth, `AGENT_POLICY` Rollout & Human Gates
- **Bearer identity:** `/spine/*` authenticates `Authorization: Bearer <key>`
  against `AGENT_KEYS=agent:key,…`. Agent identity comes **strictly from the
  header key, never from the request body**. Trust promotions
  (`POST /spine/trust/promote`, `scripts/apply-authority.sh`) require
  `SPINE_ADMIN_TOKEN`, never `AGENT_KEYS`.
- **`RESTRICTED_PREFIXES` fail-closed boot (`src/spine/agent-policy.ts`):** Agents
  with no `AGENT_POLICY` entry run unrestricted, **except** `RESTRICTED_PREFIXES`
  (`grok-*`, `cs-agent-alerts`, `payroll-desk`, `os-snapshot`, `runner`) — any
  matching key missing an `AGENT_POLICY` entry (or unknown policy fields, `*` in
  `propose`, or unkeyed policy agent) **throws at boot**. Code guards
  (`checkCsAlertProposal`, `checkPayrollDeskProposal`: `@dearborndenim.com` only,
  no attachments/bcc) run on every `POST /spine/proposals`.
- **Deploy code BEFORE `--set`:** Always deploy new `AGENT_POLICY` fields or
  `SPINE_GUARDS` code **before** running `scripts/policy-*.sh --set` (scripts
  verify live `GET /spine/policy/self`), and **never roll back past that build**
  while set in Railway.
- **`PINNED_ACTION_TYPES` (`src/spine/gates.ts`):** Human gates
  (`ad_spend_step_over_cap`, `po_draft_over_threshold`, `po_fast_lane`,
  `ap_pay_run`, `vendor_add`, `hire_flag`, `storefront_publish`, `organic_post`,
  `ad_launch`, `price_change`, `fabric_pick`, `sample_approval`,
  `techpack_signoff`, `shopify_execute`, `policy_change`, `graph_dispatch`) stay
  at **level 1 forever**; wildcards (`*`) **never** lift them.
- **`SPINE_TELEGRAM_CARDS=off` default:** Telegram approval cards are off by
  default (`src/index.ts`, `src/spine/wiring.ts`); gated proposals queue silently
  into Operational Memory `ops_actions` (and `/board`/ Chief Digest) unless
  `SPINE_TELEGRAM_CARDS=on`.

### Built-In Hands & Special Verdicts
- **`hand: 'graph'` HTTP ban:** `validateProposal` rejects `hand: 'graph'`
  (`graph_dispatch`) from any HTTP bearer (`400`); only McSecretary's in-process
  admin chat tool may file it.
- **`hand: 'email'` (`src/spine/email-hand.ts`):** **No direct HTTP send route
  exists.** Mail leaves `RFQ_MAILBOX` via Graph `sendMail`**only** when a decided
  proposal executes (`RFQ_FROM_ADDRESS` sets `from`/`replyTo` on sourcing/RFQ
  sends and requires an enabled Exchange alias on `RFQ_MAILBOX`).
- **`sample_approval` Reject is a verdict, NOT a refusal
  (`src/spine/sample-approval.ts`):** `Reject` calls `rejectSample`, rewrites
  `verdict: 'rejected'` (`approved_with_edit`), and **executes**
  `POST /api/techpacks/<id>/proven` on `design-module` (`Edit: fail_notes=<text>`
  folds into `{verdict: 'rejected', notes}`).

### Operational Memory Spine, Staff Isolation & Email Safety
- **Operational Memory (`src/memory/`, `/os/mcp`):** SQLite
  `ops_{meta,goals,threads,actions,facts,fact_versions,events,resolutions}`. Any
  spine key can `GET /spine/memory/{briefing,rules,context,changes}` (`<= 12 KB`);
  `POST /spine/memory/{batch,intake,gc}` requires unrestricted key,
  `memory_write: true`, `os_snapshot: true`, or `grok-*` (Grok bot keys clamp
  `actor` to `bot:<agent>`). Exposed on `POST /os/mcp` (`src/os/`, OAuth +
  `STAFF_UI_PASSWORD`) with a 5-min `Memory GC` cron.
- **Namespace & staff isolation (`src/staff/`, `config/staff-actions.json`):**
  `mcsecretary` and all `AGENT_KEYS` names are reserved
  (`assertNoAgentUserCollision` throws on `users.id` collision). Members get only
  their own linked mailbox/calendar tools and granted group actions with
  server-bound `user.*` fields (unknown input keys stripped; Telegram writes file
  proposals as `agent: <users.id>`).
- **`/originbot` direct actions (`src/staff/grok-action.ts`):** `grok_action`
  events (`grok-operator` or `/originbot` -registered `grok-<bot>` with explicit
  `grok_action` post grant) check grants/limits and **call the hand directly — NO
  proposal, trust ledger, or card**.
- **Inbox Sweep & RFQ safety (`src/email/`):** **NEVER `move` RFQ replies
  (`[DD-RFQ-<id>]`)** — Graph `move` re-IDs messages, breaking `rfq_replies`
  idempotency and double-filing quotes! Staff/vendor domains stay in Inbox
  (`keepSenderReason`); junk/phishing require a **2-pass** agreeing check and move
  to **`Sweep Junk`** (never `Junk Email`). South Loop Lions CPS schedule checker
  lives in `src/lions/`.

## Path-Scoped Subsystem Rules (`.claude/rules/`)
- `.claude/rules/spine-and-policy.md` — `AGENT_POLICY` fields,
  ack-drain/per-consumer delivery, built-in hands, Chief Digest, Feed/OS Watch,
  `ops_*` memory rules.
- `.claude/rules/email-and-sweep.md` — RFQ send-time vendor attribution &
  swatches, Inbox Sweep & Accounting feed, Inbox Report, morning briefing loaders.
- `.claude/rules/staff-and-operator.md` — `config/staff-actions.json` bindings,
  `cs` /purchasing groups, OPERATOR `grok_action` limits, `/staff` UI, `/os/mcp`
  OAuth.
