/**
 * payroll-desk's emails (claude_code `bin/payroll-desk.js`, the Mac mini, 2026-12-04).
 *
 * payroll-desk files three kinds of email on the built-in `email` hand from its own key,
 * `payroll-desk`: `payroll_timecard_notice` (to Merab, cc Robert), `payroll_bonus_report` and
 * `sewing_weekly_digest` (to Robert and Merab). Robert said they go out without a card, so
 * `seedPayrollDeskTrust` creates the three ledger rows at level 2 the first time McSecretary boots
 * with that key (an existing row is never touched, so a demotion sticks).
 *
 * What stops the auto-run path from mailing outsiders: `checkPayrollDeskProposal`, called on every
 * `POST /spine/proposals` whatever AGENT_POLICY says. The `payroll-desk` key may file only those
 * three types, only as `POST /send` on the `email` hand for dearborn-denim, only to and cc
 * @dearborndenim.com addresses (at least one in `to`), with no `bcc` key and no attachments; no
 * other key may file the three types at all. AGENT_POLICY cannot express a recipient rule, which is
 * why this lives in code. The key must also have an AGENT_POLICY entry (RESTRICTED_PREFIXES).
 */

import type Database from 'better-sqlite3';
import { ensureInitialTrust } from '../db/trust-queries.js';
import { isAllowedAlertRecipient } from './cs-agent-alerts.js';

export const PAYROLL_DESK_AGENT = 'payroll-desk';
export const PAYROLL_DESK_ACTION_TYPES = ['payroll_timecard_notice', 'payroll_bonus_report', 'sewing_weekly_digest'] as const;
export const PAYROLL_DESK_BRAND_ID = 'dearborn-denim';
export const PAYROLL_DESK_HAND = 'email';
/** Level 2: executes without a card and reports the send to the brand's Telegram chat. */
export const PAYROLL_DESK_TRUST_LEVEL = 2 as const;
export const PAYROLL_DESK_RECIPIENT_DOMAIN = 'dearborndenim.com';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function addresses(v: unknown): unknown[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function isPayrollType(t: unknown): boolean {
  return typeof t === 'string' && (PAYROLL_DESK_ACTION_TYPES as readonly string[]).includes(t);
}

/**
 * The refusal message for a proposal that breaks the payroll-desk rules, or null when the rules do
 * not apply or are met. `body` is the parsed proposal body before any other validation.
 */
export function checkPayrollDeskProposal(agent: string, body: Record<string, unknown>): string | null {
  const isDeskAgent = agent === PAYROLL_DESK_AGENT;
  const isDeskType = isPayrollType(body.action_type);
  if (!isDeskAgent && !isDeskType) return null;
  const types = PAYROLL_DESK_ACTION_TYPES.join(', ');
  if (!isDeskAgent) return `${String(body.action_type)} may be filed only by ${PAYROLL_DESK_AGENT}`;
  if (!isDeskType) return `${PAYROLL_DESK_AGENT} may file only ${types}`;
  const type = body.action_type as string;
  if (body.brand_id !== PAYROLL_DESK_BRAND_ID) return `${type} must be for brand ${PAYROLL_DESK_BRAND_ID}`;
  const ap = body.action_payload;
  if (!isPlainObject(ap) || ap.hand !== PAYROLL_DESK_HAND || ap.method !== 'POST' || ap.path !== '/send') {
    return `${type} must be POST /send on the ${PAYROLL_DESK_HAND} hand`;
  }
  const mail = isPlainObject(ap.body) ? ap.body : {};
  const to = addresses(mail.to);
  if (to.length === 0) return `${type} must name a recipient in to`;
  if (![...to, ...addresses(mail.cc)].every(isAllowedAlertRecipient)) {
    return `${type} may only be sent to @${PAYROLL_DESK_RECIPIENT_DOMAIN} addresses`;
  }
  if (Object.prototype.hasOwnProperty.call(mail, 'bcc')) return `${type} may not carry bcc`;
  if (Object.prototype.hasOwnProperty.call(mail, 'attachments')) return `${type} may not carry attachments`;
  return null;
}

/**
 * Creates the three `payroll-desk` ledger rows at level 2 when that key is in AGENT_KEYS and a row
 * does not exist yet. Returns how many rows were created.
 */
export function seedPayrollDeskTrust(db: Database.Database, agentNames: Iterable<string>, nowIso: string): number {
  if (![...agentNames].includes(PAYROLL_DESK_AGENT)) return 0;
  let created = 0;
  for (const action_type of PAYROLL_DESK_ACTION_TYPES) {
    if (ensureInitialTrust(db, { agent: PAYROLL_DESK_AGENT, brand_id: PAYROLL_DESK_BRAND_ID, action_type }, PAYROLL_DESK_TRUST_LEVEL, nowIso)) created++;
  }
  return created;
}
