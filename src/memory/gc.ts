import type Database from 'better-sqlite3';
import { getCurrentRev, nextRev, type OpsActionRow, type OpsFactRow, type OpsThreadRow } from './schema.js';

export const CLOSED_ACTION_RETENTION_DAYS = 7;

export interface MemoryGcResult {
  ok: true;
  rev: number;
  ran_at: string;
  quarantined_facts: number;
  reclaimed_leases: number;
  quarantined_actions: number;
  promoted_waiting: number;
  auto_resolved_threads: number;
  vacuumed_actions: number;
}

/**
 * Deterministic Operational Memory Garbage Collector:
 * 1. Quarantines active facts where valid_until IS NULL AND quarantined_at IS NULL AND review_after <= nowIso.
 * 2. Reclaims expired action leases (status = 'in_progress' AND lease_expires_at <= nowIso):
 *    attempts < 2 -> status = 'ready' (clear lease); else -> status = 'quarantined' (clear lease).
 * 3. Promotes overdue AI waiting actions (status = 'waiting' AND owner_type LIKE 'ai%' AND next_check_at <= nowIso) -> 'ready'.
 * 4. Auto-resolves active threads with 0 non-closed actions, hold_rule IS NULL, and (stage IN ('done','resolved') OR review_after <= nowIso).
 * 5. Vacuums closed ops_actions (status IN ('done','dropped') AND completed_at < now - 7d).
 */
export function runMemoryGc(db: Database.Database, nowIso: string): MemoryGcResult {
  const cutoff7d = new Date(Date.parse(nowIso) - CLOSED_ACTION_RETENTION_DAYS * 86_400_000).toISOString();

  return db.transaction((): MemoryGcResult => {
    const expiredFacts = db.prepare(`
      SELECT * FROM ops_facts
      WHERE valid_until IS NULL AND quarantined_at IS NULL AND review_after <= ?
    `).all(nowIso) as OpsFactRow[];

    const expiredLeases = db.prepare(`
      SELECT * FROM ops_actions
      WHERE status = 'in_progress' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
    `).all(nowIso) as OpsActionRow[];

    const overdueWaiting = db.prepare(`
      SELECT * FROM ops_actions
      WHERE status = 'waiting' AND LOWER(owner_type) LIKE 'ai%' AND next_check_at <= ?
    `).all(nowIso) as OpsActionRow[];

    const staleEmptyThreads = db.prepare(`
      SELECT * FROM ops_threads t
      WHERE t.status = 'active'
        AND (t.hold_rule IS NULL OR TRIM(t.hold_rule) = '')
        AND (t.stage IN ('done', 'resolved') OR t.review_after <= ?)
        AND NOT EXISTS (
          SELECT 1 FROM ops_actions a
          WHERE a.thread_id = t.thread_id
            AND a.status NOT IN ('done', 'dropped')
        )
    `).all(nowIso) as OpsThreadRow[];

    const hasStateMutations =
      expiredFacts.length > 0
      || expiredLeases.length > 0
      || overdueWaiting.length > 0
      || staleEmptyThreads.length > 0;

    const rev = hasStateMutations ? nextRev(db) : getCurrentRev(db);

    if (expiredFacts.length > 0) {
      const stmt = db.prepare(`
        UPDATE ops_facts
        SET quarantined_at = ?, quarantine_reason = 'TTL_EXPIRED', rev = ?, updated_at = ?
        WHERE fact_key = ?
      `);
      for (const f of expiredFacts) {
        stmt.run(nowIso, rev, nowIso, f.fact_key);
      }
    }

    let reclaimed_leases = 0;
    let quarantined_actions = 0;
    if (expiredLeases.length > 0) {
      const reclaimStmt = db.prepare(`
        UPDATE ops_actions
        SET status = 'ready', lease_holder = NULL, lease_expires_at = NULL, rev = ?, updated_at = ?
        WHERE action_id = ?
      `);
      const quarantineStmt = db.prepare(`
        UPDATE ops_actions
        SET status = 'quarantined', lease_holder = NULL, lease_expires_at = NULL, rev = ?, updated_at = ?
        WHERE action_id = ?
      `);
      for (const a of expiredLeases) {
        if (a.attempts < 2) {
          reclaimStmt.run(rev, nowIso, a.action_id);
          reclaimed_leases++;
        } else {
          quarantineStmt.run(rev, nowIso, a.action_id);
          quarantined_actions++;
        }
      }
    }

    if (overdueWaiting.length > 0) {
      const promoteStmt = db.prepare(`
        UPDATE ops_actions
        SET status = 'ready', rev = ?, updated_at = ?
        WHERE action_id = ?
      `);
      for (const a of overdueWaiting) {
        promoteStmt.run(rev, nowIso, a.action_id);
      }
    }

    if (staleEmptyThreads.length > 0) {
      const resolveStmt = db.prepare(`
        UPDATE ops_threads
        SET status = 'resolved', resolved_at = ?, rev = ?, updated_at = ?
        WHERE thread_id = ?
      `);
      for (const t of staleEmptyThreads) {
        resolveStmt.run(nowIso, rev, nowIso, t.thread_id);
      }
    }

    const vacuumed_actions = db.prepare(`
      DELETE FROM ops_actions
      WHERE status IN ('done', 'dropped') AND completed_at IS NOT NULL AND completed_at < ?
    `).run(cutoff7d).changes;

    db.prepare(`
      INSERT INTO ops_meta (key, value) VALUES ('last_gc_at', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(nowIso);

    if (hasStateMutations || vacuumed_actions > 0) {
      db.prepare(`
        INSERT OR IGNORE INTO ops_events (
          rev, occurred_at, actor, surface, event_kind, summary_line, idempotency_key
        ) VALUES (?, ?, 'gc', 'cron', 'gc_sweep', ?, ?)
      `).run(
        rev,
        nowIso,
        `GC: quarantined_facts=${expiredFacts.length}, reclaimed_leases=${reclaimed_leases}, quarantined_actions=${quarantined_actions}, promoted_waiting=${overdueWaiting.length}, auto_resolved_threads=${staleEmptyThreads.length}, vacuumed_actions=${vacuumed_actions}`,
        `gc:${nowIso}:${rev}`,
      );
    }

    return {
      ok: true,
      rev,
      ran_at: nowIso,
      quarantined_facts: expiredFacts.length,
      reclaimed_leases,
      quarantined_actions,
      promoted_waiting: overdueWaiting.length,
      auto_resolved_threads: staleEmptyThreads.length,
      vacuumed_actions,
    };
  })();
}
