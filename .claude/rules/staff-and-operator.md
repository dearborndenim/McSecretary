---
paths:
  - "src/staff/**"
  - "src/os/**"
  - "config/staff-actions.json"
---
# Staff Access, OPERATOR Direct Actions, `/staff` UI & Company OS MCP

## Staff Tool Policy & Catalogue (`src/staff/`, `config/staff-actions.json`)
- **Strict member isolation (`tool-policy.ts`, `chat-prompt.ts`):** Admins get all tools.
  Non-admin members get **only** their own linked-mailbox email + calendar tools (every `account`
  must belong to the member; every `account`/`*_id`/`*_ids` must match `^[A-Za-z0-9_=@.+-]+$`; no
  linked mailbox = zero personal tools) plus granted group actions (`users.grants_json`). Members
  **never** receive SMS, To Do (`src/tasks/todo.ts` is hardcoded to Robert's mailbox), journal,
  master knowledge, schedule, empire, or graph tools (`buildVolatileSystemText(ctx, isAdmin)`).
- **Catalogue validation (`catalogue.ts`):** Malformed `config/staff-actions.json` or a group
  referencing a hand absent from `dearborn-denim.json` stops boot. Placeholders `{name}` may
  reference only declared `params` or `bind`
  (`user.location_id | user.brand_id | user.id | user.name | brand.location_id | proposal.id`,
  plus `{#arr}`/`{arr.field}` in write `summary`). Write actions cannot use `PINNED_ACTION_TYPES`.
- **Telegram staff execution (`execute.ts`, `notify.ts`):** Re-checks grants, drops undeclared
  input keys (preventing location/brand spoofing), rejects `/`, `\`, `.`, `..` in path params, and
  runs reads via `readHandPath` (`/api/integration/` only, 20s timeout, 8 KB cap; optional
  `render` in `src/staff/render.ts` formats `<= 3,500` chars). Writes file Spine proposals as
  `agent: <users.id>` with `dedupe: 'pending_or_recent'` (blocks identical pending or `< 15 min`
  non-rejected/expired requests), `30/hr` per-user cap, `ensureInitialTrust` (`initial_level` 1–3,
  never touching existing rows), and `{{proposal.id}}` swapped into HTTP hand bodies at execution.
  Non-admin requesters get 1-line Telegram outcome notices on approve/fail/reject/expire
  (`notify.ts`).

## Group Contracts (`cs` & Purchasing)
- **`cs` group (`cs-desk` hand):** Every read/write binds `brand` from `users.brand_id` (`cs-desk`
  returns `404` cross-brand); writes bind `author = users.id` (Kristina's `users.id`**must** be
  `kristina`) and `idempotency_key = proposal.id`. `cs_reply` (`cs_staff_reply`, irreversible,
  level 1) sends a real customer email (`CS_DESK_TEXT_MAX = 20,000` enforced on card edits);
  `cs_note`, `cs_close`, `cs_assign_me` start at `initial_level: 2`.
- **Purchasing (`kanban-purchaser` hand):** `kanban-purchaser` owns lane routing (`< $2,000` auto,
  `>= $2,000` staged for `PO_APPROVERS`, `< $200` /urgent Amazon/Home Depot fast lane;
  `po_fast_lane` is pinned level 1). `vendor_po_draft` and `material_request` sit in `office`
  (`initial_level: 2`, `operator: true`). `vendor_po_approve` (binds `approver_id <- users.id`,
  `approved_by <- users.name`, verifies exact cent total + `version`) and `vendor_create` belong
  to **no group** (admin-only).

## OPERATOR & Assistant Direct Actions (`src/staff/grok-action.ts`, `limits.ts`, `po-lookup.ts`)
- **Direct execution boundary (NO proposal, NO trust ledger, NO card):** Triggered by
  `grok_action` events from `grok-bots` (`source_hand: 'grok-operator'`,
  `payload.bot: 'operator'`) or an assistant key `grok-<bot>` (never reserved slugs
  `bots|operator|chief|inbox|task`; requires exact `grok_action` in `AGENT_POLICY`
  `events.post_types`, matching `/originbot` registration and `origin.person`).
- **Audit & idempotency:** Recorded in `operator_action_audit` with
  `UNIQUE(posted_by, idempotency_key)` and `UNIQUE(posted_by, request_id)` (duplicates return
  `{duplicate: true, status}` without re-running; rows `running > 10 min` surface on
  `/staff/activity`), calling the upstream hand directly with `handIdempotencyKey`
  (`grok-op-<request_id>-<12hex>`).
- **OPERATOR-only behaviors & limits:** `wholeNumbersAsText` coerces integer PO IDs; brand
  `locations` aliases resolve to Shopify GIDs; `store_inventory_set` at Factory adds
  `allow_factory_set: true`**only** on the OPERATOR path (Telegram Factory recounts stay refused);
  `vendor_po_receive` adds `allow_over: true` after `po_receipt` pre-read flags short/over
  quantities (`flag_for_robert`); `inventory_transfer` enforces `per_sku: 25` hard cap;
  `vendor_po_lookup` reads `status=ordered` and compacts output under `PO_ANSWER_MAX = 30,000`
  chars.
- **Replies & escalations:** Replies post `action_result` to `grok_task_chief` (or
  `grok_task_<bot>`) and fire wake hooks. Unknown actions (including `work_order`), param/hand
  4xx, or 5xx file a `grok_report` (`needs_claude`, `ESCALATION_TEXT_MAX = 12,000`, summary
  `<= 2,000`) — except a `grok-<bot>` failing identity/origin check gets a plain refusal and never
  files a work order.

## `/staff` Admin UI & `/os/mcp` Connector (`src/staff/ui/`, `src/os/`)
- **Staff UI (`/staff*`, mounted before legacy routes):** Requires both `STAFF_UI_PASSWORD` and
  `SPINE_ADMIN_TOKEN` (else `503`). Uses `HttpOnly; Secure; SameSite=Lax` `staff_session` cookie
  (HMAC over `SPINE_ADMIN_TOKEN` + password digest **plus** unrevoked `staff_sessions` DB row),
  session-derived CSRF, `5` attempts / `15 min` per last `X-Forwarded-For` IP (`429` before body
  read), PRG `303` + 60s signed `staff_flash`, auto-escaped `html` template tag
  (`CSP: default-src 'none'`, zero client JS), and `admin_audit` logging on every login/write.
- **Company OS Connector (`src/os/`, `/os/*` & `/.well-known/oauth-*`):** Confidential OAuth
  client (`OS_CONNECTOR_CLIENT_ID >= 24` chars, `OS_CONNECTOR_CLIENT_SECRET >= 43` chars,
  `STAFF_UI_PASSWORD`, `SPINE_ADMIN_TOKEN`; any missing/short -> `503`). Shares the staff IP login
  limiter + global `20/hr` wrong-password cap (`8 KB`/`10s` OAuth body limits; `10/15m` failed
  token client-auth IP cap). `POST /os/mcp` checks `Authorization: Bearer` header before reading
  body (`<= 64 KB`, `GET`/`DELETE` -> `405`); password or admin-token rotation revokes old
  `os_oauth_tokens` families immediately; revocable via `/staff` or
  `admin.ts os-connector-revoke`.
