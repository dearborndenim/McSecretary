import type Database from 'better-sqlite3';
import { insertEvent, listMissedDeliveries, listStaleEvents, markMissedDeliveriesAlerted } from '../db/event-queries.js';
import { listFailedRunsSince } from '../db/run-index-queries.js';
import { trustSummarySince } from '../db/trust-queries.js';
import { listReviewProposals, listReviewRuns, listReviewTrust } from '../db/review-queries.js';
import { computeAgentReview, formatAgentReview } from './agent-review.js';
import { expireAndNotify } from './decision-events.js';
import { ctLabel } from './os-store.js';
import type { ProposalRow } from './types.js';

const LIST_CAP = 10;

/**
 * 5 AM sweep: expire stale proposals, and build a short health report of
 * expired proposals, undrained events > 7d, and failed runs in the last 24h.
 * Returns null when there is nothing to report (no message is sent).
 * `onExpired` gets the rows this sweep expired (staff requester notices).
 * `feedLines` is the feed watch's section (`formatFeedSection`), appended as is.
 */
export function runExpirySweep(
  db: Database.Database, nowIso: string, onExpired?: (rows: ProposalRow[]) => void, feedLines: string[] = [],
): string | null {
  const expired = expireAndNotify(db, nowIso);
  if (onExpired && expired.length > 0) {
    try { onExpired(expired); } catch (err) { console.error('spine: expiry notice failed', err); }
  }
  const stale = listStaleEvents(db, 7, nowIso);
  const since = new Date(new Date(nowIso).getTime() - 86_400_000).toISOString();
  const failed = listFailedRunsSince(db, since);
  if (expired.length === 0 && stale.length === 0 && failed.length === 0 && feedLines.length === 0) return null;

  const lines: string[] = ['Spine health'];
  if (expired.length) {
    lines.push(`Expired ${expired.length} proposal${expired.length === 1 ? '' : 's'} unanswered:`);
    for (const p of expired.slice(0, LIST_CAP)) lines.push(`  #${p.id} ${p.agent} ${p.action_type}`);
    if (expired.length > LIST_CAP) lines.push(`  …and ${expired.length - LIST_CAP} more`);
  }
  if (stale.length) lines.push(`${stale.length} event${stale.length === 1 ? '' : 's'} undrained > 7d (oldest: ${stale[0]!.event_type} from ${stale[0]!.source_hand})`);
  if (failed.length) {
    lines.push(`${failed.length} failed run${failed.length === 1 ? '' : 's'} in 24h:`);
    for (const r of failed.slice(0, LIST_CAP)) lines.push(`  ${r.agent} ${r.run_id} ${r.outcome}${r.notes ? ` — ${r.notes}` : ''}`);
    if (failed.length > LIST_CAP) lines.push(`  …and ${failed.length - LIST_CAP} more`);
  }
  lines.push(...feedLines);
  return lines.join('\n');
}

/** Event types with several consumers, each of which must take every event (SR-20261027-001). */
export const DELIVERY_CONSUMERS: Record<string, string[]> = {
  design_sheet_executed: ['design-artist', 'sourcing', 'costing'],
};
const MISSED_AFTER_MS = 24 * 3_600_000;
const MISSED_LIST_CAP = 20;

/**
 * Missed-sheet health check (PR #17 follow-up): a design_sheet_executed event
 * with no delivery row for one of its consumers after 24 hours becomes one
 * `missed_delivery` task for Chief on grok_task_chief (Robert, 2026-10-27:
 * alerts go to Chief, never a card, Telegram or the briefing). Each
 * (event, consumer) is reported once. Returns the task's event id, or null.
 */
export function runMissedDeliveryCheck(db: Database.Database, nowIso: string): number | null {
  const olderThan = new Date(new Date(nowIso).getTime() - MISSED_AFTER_MS).toISOString();
  return db.transaction(() => {
    const misses = Object.entries(DELIVERY_CONSUMERS)
      .flatMap(([type, agents]) => agents.flatMap((a) => listMissedDeliveries(db, type, a, olderThan).map((m) => ({ ...m, event_type: type }))))
      .sort((a, b) => a.event_id - b.event_id || a.agent.localeCompare(b.agent));
    if (misses.length === 0) return null;
    markMissedDeliveriesAlerted(db, misses, nowIso);
    const shown = misses.slice(0, MISSED_LIST_CAP);
    const lines = shown.map((m) => `${m.event_type} #${m.event_id} (${m.brand_id}, ${m.received_at.slice(0, 16)}Z): ${m.agent} has not taken it`);
    if (misses.length > shown.length) lines.push(`…and ${misses.length - shown.length} more`);
    return insertEvent(db, {
      source_hand: 'mcsecretary', brand_id: 'dearborn-denim', event_type: 'grok_task_chief', urgent: false,
      payload: {
        task_id: `missed-delivery-${nowIso.replace(/\D/g, '').slice(0, 14)}`,
        kind: 'missed_delivery',
        args: {
          for: 'chief',
          message: `${misses.length} event${misses.length === 1 ? '' : 's'} not taken by an agent after 24 hours. Tell Robert in Grok; the agent named has probably stopped draining.`,
          lines,
          missed: shown,
        },
        notify: false, due: null, filed_by: 'mcsecretary', reply_type: null,
      },
    }, nowIso);
  })();
}

/** No contact (an authenticated post to /spine/os/snapshot) for this long = the Mac mini is silent (Company OS § 4). */
export const OS_SILENT_AFTER_MS = 15 * 60_000;
export const OS_WATCH_SCHEDULE = '*/5 * * * *';
/** Boot times further apart than this mean the Mac mini restarted (a second or two is clock noise). */
export const OS_RESTART_MIN_MS = 60_000;

export interface OsWatchInput {
  /** The latest snapshot ever stored (McSecretary's received_at), or null before the first valid one. */
  latest: { received_at: string; boot_time: string } | null;
  /** The latest authenticated post to /spine/os/snapshot, accepted or refused (null: none recorded). */
  lastContactAt: string | null;
  /** The open "silent" notice: the last contact and the stored boot_time when the silence was reported. */
  open: { last_contact_at: string; boot_time: string } | null;
  /** When this process's watch started: no "silent" until it has itself watched for 15 minutes. */
  watchingSince: string;
  nowIso: string;
}

export type OsWatchDecision =
  | { action: 'none' }
  | { action: 'silent'; last_contact_at: string }
  | { action: 'back'; last_contact_at: string; back_at: string; restarted: boolean; boot_time: string };

/**
 * The Mac mini watch as a pure function. Nothing until a valid snapshot has ever been stored. Then
 * one "silent" notice once there has been no contact (accepted or refused post) for more than 15
 * minutes, but only after this process has been watching for 15 minutes (so McSecretary's own
 * downtime never reads as the Mac's silence); none again while that notice is open; one "back"
 * notice at the next contact, `restarted` when the stored boot_time moved by more than a minute.
 */
export function decideOsWatch({ latest, lastContactAt, open, watchingSince, nowIso }: OsWatchInput): OsWatchDecision {
  if (!latest) return { action: 'none' };
  const contact = lastContactAt !== null && lastContactAt > latest.received_at ? lastContactAt : latest.received_at;
  if (open) {
    if (contact > open.last_contact_at) {
      const restarted = Math.abs(Date.parse(latest.boot_time) - Date.parse(open.boot_time)) > OS_RESTART_MIN_MS;
      return { action: 'back', last_contact_at: open.last_contact_at, back_at: contact, restarted, boot_time: latest.boot_time };
    }
    return { action: 'none' };
  }
  const now = Date.parse(nowIso);
  if (now - Date.parse(watchingSince) < OS_SILENT_AFTER_MS) return { action: 'none' };
  if (now - Date.parse(contact) > OS_SILENT_AFTER_MS) return { action: 'silent', last_contact_at: contact };
  return { action: 'none' };
}

/** The plain title and message of a watch notice for Chief (to pass to Robert). Only what is known. */
export function osWatchNotice(d: Exclude<OsWatchDecision, { action: 'none' }>, nowIso: string): { title: string; message: string } {
  const last = ctLabel(d.last_contact_at, nowIso);
  if (d.action === 'silent') {
    return { title: 'Mac mini silent', message: `No report from the Mac mini since ${last}.` };
  }
  const restart = d.restarted ? ` It restarted (start-up time ${ctLabel(d.boot_time, nowIso)}).` : '';
  return {
    title: 'Mac mini back',
    message: `The Mac mini is reporting again at ${ctLabel(d.back_at, nowIso)}; nothing came from it after ${last}.${restart}`,
  };
}

/**
 * Every five minutes: run decideOsWatch over the stored state and post at most one
 * `grok_task_chief` notify task (the Inbox Report's shape; no card, no Telegram). The notice and
 * the state change are one transaction. `watchingSince` is when this process started watching.
 * Returns the task's event id, or null.
 */
export function runOsWatch(db: Database.Database, nowIso: string, watchingSince: string): number | null {
  return db.transaction(() => {
    const latest = db.prepare('SELECT received_at, boot_time FROM os_snapshot ORDER BY id DESC LIMIT 1').get() as
      { received_at: string; boot_time: string } | undefined;
    const state = db.prepare('SELECT * FROM os_watch_state WHERE id = 1').get() as
      { last_contact_at: string | null; silent_notice_at: string | null; silent_last_contact_at: string | null; silent_boot_time: string | null } | undefined;
    const open = state?.silent_notice_at && state.silent_last_contact_at !== null && state.silent_boot_time !== null
      ? { last_contact_at: state.silent_last_contact_at, boot_time: state.silent_boot_time }
      : null;
    const d = decideOsWatch({ latest: latest ?? null, lastContactAt: state?.last_contact_at ?? null, open, watchingSince, nowIso });
    if (d.action === 'none') return null;
    const { title, message } = osWatchNotice(d, nowIso);
    const id = insertEvent(db, {
      source_hand: 'mcsecretary', brand_id: 'dearborn-denim', event_type: 'grok_task_chief', urgent: false,
      payload: {
        task_id: `os-watch-${d.action}-${nowIso.replace(/\D/g, '').slice(0, 14)}`,
        kind: 'notify', notify: true, due: null, filed_by: 'mcsecretary', reply_type: null,
        args: {
          audience: 'for_rob', title, message, order_id: null,
          deliver: 'Send this to Rob as it is. Do not forward it to any other bot, person or email.',
        },
      },
    }, nowIso);
    if (d.action === 'silent') {
      db.prepare(`INSERT INTO os_watch_state (id, silent_notice_at, silent_last_contact_at, silent_boot_time, silent_event_id, updated_at)
        VALUES (1, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET silent_notice_at = excluded.silent_notice_at, silent_last_contact_at = excluded.silent_last_contact_at,
          silent_boot_time = excluded.silent_boot_time, silent_event_id = excluded.silent_event_id, updated_at = excluded.updated_at`)
        .run(nowIso, d.last_contact_at, latest!.boot_time, id, nowIso);
    } else {
      db.prepare(`UPDATE os_watch_state SET silent_notice_at = NULL, silent_last_contact_at = NULL, silent_boot_time = NULL,
        back_event_id = ?, updated_at = ? WHERE id = 1`).run(id, nowIso);
    }
    return id;
  })();
}

/** Monthly trust summary for Robert (spec §4.4: promotion is his call). */
export function buildTrustMonthlySummary(db: Database.Database, sinceIso: string): string | null {
  const rows = trustSummarySince(db, sinceIso);
  if (rows.length === 0) return null;
  const byAgent = new Map<string, typeof rows>();
  for (const r of rows) {
    const list = byAgent.get(r.agent) ?? [];
    list.push(r);
    byAgent.set(r.agent, list);
  }
  const lines: string[] = [`Trust summary since ${sinceIso.slice(0, 10)}`];
  for (const [agent, list] of byAgent) {
    lines.push(agent);
    for (const r of list) {
      lines.push(`  ${r.action_type} L${r.level} · ${r.approved_as_proposed} as proposed · ${r.approved_with_edit} edited · ${r.rejected} rejected`);
    }
  }
  lines.push('Reply "promote <agent> <action> <level>" to change a level.');
  return lines.join('\n');
}

/** Default and maximum window of the agent review, in days (spec §4). */
export const AGENT_REVIEW_DEFAULT_DAYS = 30;
export const AGENT_REVIEW_MAX_DAYS = 90;

/** Start of the trailing `days` days before `nowIso` — the `/agentreview [days]` window. */
export function trailingDaysSince(nowIso: string, days: number): string {
  return new Date(Date.parse(nowIso) - days * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * The agent review message for [sinceIso, nowIso]. The monthly job passes the
 * same `since` as the trust summary (one calendar month back); `/agentreview`
 * passes `trailingDaysSince`.
 */
export function buildAgentReview(db: Database.Database, sinceIso: string, nowIso: string): string {
  return formatAgentReview(computeAgentReview({
    proposals: listReviewProposals(db, sinceIso),
    runs: listReviewRuns(db, sinceIso),
    trust: listReviewTrust(db),
    sinceIso,
    nowIso,
  }));
}
