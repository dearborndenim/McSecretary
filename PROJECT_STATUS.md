# McSecretary — Project Status

**Last updated:** 2026-12-25 · **Status:** Live in production  
**Service:** Railway `mcsecretary-triage` (`https://mcsecretary-triage-production.up.railway.app`) · **Repo:** `dearborndenim/McSecretary` (`main` auto-deploys)

## Current Deployed State
- **Core Secretary & Telegram Bot:** Multi-user TypeScript/Node.js service (`better-sqlite3` on Railway `/data`, Grammy Telegram bot routed by `chat_id -> user_id`, PID-1 start command `node --import tsx src/index.ts`). Manages 2 Outlook accounts for Robert plus linked staff mailboxes/calendars via Microsoft Graph (single Azure AD app; secret expires `2027-10-02`), morning briefings, journaling, Microsoft To Do, and read-only GitHub empire tools (`list_projects`, `read_project_status` only; zero write helpers or `child_process` imports; Nightly Foreman retired).
- **Agent-Graph Spine (`/spine/*`):** Bearer-authenticated (`AGENT_KEYS`, identity from header only) with fail-closed `AGENT_POLICY` boot checks for `RESTRICTED_PREFIXES` (`grok-*`, `cs-agent-alerts`, `payroll-desk`, `os-snapshot`, `runner`), `PINNED_ACTION_TYPES` locked at level 1 forever, acknowledged event drain (`drain?ack=1` + `/ack`), per-consumer delivery tracking (`spine_event_deliveries`), multi-brand `forward_brand`, and built-in hands (`notes`, `email`, `graph`, `feedback`, `sample_approval`).
- **Silent Proposal Queuing (`SPINE_TELEGRAM_CARDS=off` default):** Shipped Dec 22 (`2f2fdc3`). Telegram approval cards are off by default; gated proposals queue silently into Operational Working Memory (`ops_actions`) and surface via `/board` and Chief Digest instead of spamming Telegram.
- **Operational Working Memory (`/spine/memory/*`) & Company OS MCP (`/os/mcp`):** Shipped Dec 22 (`82983e1`, `6348454`). Canonical SQLite operational state (`ops_{meta,goals,threads,actions,facts,fact_versions,events,resolutions}`), 4-way intake, 5-min `Memory GC`, compound ID tokenization, and confidential OAuth MCP connector at `/os/mcp`.
- **Executive Report Card & Focus Board (`/board`, `/board/tv/<token>`):** Shipped Dec 22 (`0783cc8`). Mobile-first executive scorecard and focus board aggregating live KPIs, CS stats, cash/plan directives, and pending actions.
- **Staff Access, `/staff` Admin UI & `/originbot` `grok_action`:** Strict member mailbox/action isolation (`config/staff-actions.json`), server-rendered `/staff` admin console, and direct hand execution via `grok_action` events (`grok-operator` and `/originbot`-registered assistants) logged in `operator_action_audit` with zero proposal/card overhead.
- **Purchasing Lanes (`kanban-purchaser` hand):** Supply trims/consumables auto-approve under **`$2,000`**; orders **`>= $2,000`** stage for `PO_APPROVERS`; `< $200` / urgent Amazon & Home Depot fast lane stays pinned at level 1 (`po_fast_lane`).
- **Inbox Sweep, Accounting Feed & Watchers:** 15-min Inbox Sweep (`INBOX_SWEEP_MODE`, RFQ reply never-move rule, 2-pass `Sweep Junk` guard), live Accounting Document Feed (`INBOX_SWEEP_ACCOUNTING` emitting `accounting_document` events for `quickbooks-sync`), weekday Inbox Report (`0 7,12,17 * * 1-5`), Chief Digest (`0 7,12,17 * * *` with bank-number masking), hourly Feed Watch (`:40`, weekly feeds stale at `expected + 24h`), 5-min OS Watch, and South Loop Lions CPS schedule checker (`/lions`).

## Active Guardrails & Known Traps
- **Deploy order:** Deploy new `AGENT_POLICY` / `SPINE_GUARDS` code **before** running `scripts/policy-*.sh --set` or `scripts/apply-authority.sh --set`, and never roll back past that build while set in Railway.
- **Test baseline & git trap:** Running `npx vitest run` rewrites tracked `data/journal/secretary/master-*.md` — always run `git checkout -- data/journal` immediately after tests and never `git add -A`. Five tests in `tests/briefing/briefing-ux-polish-4.test.ts` fail on stale `2026-04-25` fixture timestamps (pre-existing).

## Open Backlog
- Move vitest `JOURNAL_PATH` to a temp directory so test runs stop dirtying tracked `data/journal/secretary/master-*.md`.
- Fix the 5 aged fixture dates in `tests/briefing/briefing-ux-polish-4.test.ts`.
- Multi-brand chat-router follow-ups: support query strings in `read_hand` (`resolveHandUrl`), keep `hands.graph` override guard enforced before any brand config sets it, and filter admin-only graph tool definitions from member sessions if noisy.
- Secretary feature backlog (deferred/lower priority): meeting prep notes, SharePoint/OneDrive filing, proactive calendar time-blocking.

*Historical build logs (April–November 2026) archived verbatim in [docs/archive/PROJECT_STATUS-archive-2026.md](docs/archive/PROJECT_STATUS-archive-2026.md).*
