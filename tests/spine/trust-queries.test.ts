import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema } from '../../src/db/schema.js';
import {
  getTrustLevel, recordTrustDecision, promoteTrust, demoteTrust, getTrustRow, trustSummarySince, listTrustRowsForAgent,
} from '../../src/db/trust-queries.js';
import { listAdminTrust } from '../../src/spine/admin-read.js';

const K = { agent: 'marketing-manager', brand_id: 'dearborn-denim', action_type: 'creative_request' };
const NOW = '2026-09-07T12:00:00.000Z';

describe('trust ledger', () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(':memory:'); initializeSchema(db); });
  afterEach(() => db.close());

  it('defaults to level 1 with no row', () => {
    expect(getTrustLevel(db, K)).toBe(1);
    expect(getTrustRow(db, K)).toBeUndefined();
  });

  it('records decisions and creates the row on first write', () => {
    recordTrustDecision(db, K, 'approved', NOW);
    recordTrustDecision(db, K, 'approved_with_edit', NOW);
    recordTrustDecision(db, K, 'rejected', NOW);
    const row = getTrustRow(db, K)!;
    expect(row.level).toBe(1);
    expect(row.approved_as_proposed).toBe(1);
    expect(row.approved_with_edit).toBe(1);
    expect(row.rejected).toBe(1);
  });

  it('promotes routine actions and refuses pinned ones', () => {
    expect(promoteTrust(db, K, 2, 'robert', NOW)).toEqual({ ok: true, level: 2 });
    expect(getTrustLevel(db, K)).toBe(2);
    const pinned = { ...K, action_type: 'ad_launch' };
    expect(promoteTrust(db, pinned, 2, 'robert', NOW)).toEqual({ ok: false, reason: 'pinned', level: 1 });
    expect(getTrustLevel(db, pinned)).toBe(1);
  });

  it('refuses promotion above 3 or below 0', () => {
    expect(promoteTrust(db, K, 4 as never, 'robert', NOW).ok).toBe(false);
    expect(promoteTrust(db, K, -1 as never, 'robert', NOW).ok).toBe(false);
  });

  it('a rejection at level 2 or 3 demotes to 1 automatically', () => {
    promoteTrust(db, K, 3, 'robert', NOW);
    const r = recordTrustDecision(db, K, 'rejected', NOW);
    expect(r.demoted).toBe(true);
    expect(getTrustLevel(db, K)).toBe(1);
    expect(getTrustRow(db, K)!.last_change_by).toBe('auto-demote');
  });

  it('a rejection at level 1 does not change level', () => {
    const r = recordTrustDecision(db, K, 'rejected', NOW);
    expect(r.demoted).toBe(false);
    expect(getTrustLevel(db, K)).toBe(1);
  });

  it('explicit demote sets level 1', () => {
    promoteTrust(db, K, 2, 'robert', NOW);
    demoteTrust(db, K, 'robert', NOW);
    expect(getTrustLevel(db, K)).toBe(1);
  });

  it('summary lists rows changed or decided since a date', () => {
    recordTrustDecision(db, K, 'approved', NOW);
    recordTrustDecision(db, { ...K, action_type: 'noop' }, 'approved', '2026-08-01T00:00:00.000Z');
    const rows = trustSummarySince(db, '2026-09-01T00:00:00.000Z');
    expect(rows.map((r) => r.action_type)).toEqual(['creative_request']);
  });

  it('listTrustRowsForAgent returns only that agent\'s rows, ordered by brand then action', () => {
    promoteTrust(db, { ...K, action_type: 'noop' }, 2, 'robert', NOW);
    promoteTrust(db, K, 2, 'robert', NOW);
    promoteTrust(db, { ...K, agent: 'finance' }, 2, 'robert', NOW);
    const rows = listTrustRowsForAgent(db, K.agent);
    expect(rows.map((r) => r.action_type)).toEqual(['creative_request', 'noop']);
    expect(rows.every((r) => r.agent === K.agent)).toBe(true);
    expect(listTrustRowsForAgent(db, 'nobody')).toEqual([]);
  });

  it('can set a pinned action to level 0 or 1, never above', () => {
    const pinned = { ...K, action_type: 'ad_launch' };
    expect(promoteTrust(db, pinned, 0, 'robert', NOW)).toEqual({ ok: true, level: 0 });
    expect(promoteTrust(db, pinned, 1, 'robert', NOW)).toEqual({ ok: true, level: 1 });
    expect(promoteTrust(db, pinned, 2, 'robert', NOW).ok).toBe(false);
  });

  it('pattern_draft defaults to level 1 with no ledger row and is not pinned, so it can be promoted', () => {
    const patternDraft = { ...K, action_type: 'pattern_draft' };
    expect(getTrustLevel(db, patternDraft)).toBe(1);
    expect(getTrustRow(db, patternDraft)).toBeUndefined();
    // Not pinned: promotion to 2 or 3 must succeed, not be refused with reason 'pinned'.
    expect(promoteTrust(db, patternDraft, 2, 'robert', NOW)).toEqual({ ok: true, level: 2 });
    expect(getTrustLevel(db, patternDraft)).toBe(2);
    expect(promoteTrust(db, patternDraft, 3, 'robert', NOW)).toEqual({ ok: true, level: 3 });
  });

  describe('wildcard rows', () => {
    const W = (agent: string, action_type: string) => ({ agent, brand_id: K.brand_id, action_type });

    it('resolves exact, then (agent, *), then (*, action), then (*, *), then 1', () => {
      expect(getTrustLevel(db, K)).toBe(1);
      promoteTrust(db, W('*', '*'), 2, 'robert', NOW);
      expect(getTrustLevel(db, K)).toBe(2);
      promoteTrust(db, W('*', K.action_type), 3, 'robert', NOW);
      expect(getTrustLevel(db, K)).toBe(3);
      promoteTrust(db, W(K.agent, '*'), 0, 'robert', NOW);
      expect(getTrustLevel(db, K)).toBe(0);
      promoteTrust(db, K, 1, 'robert', NOW);
      expect(getTrustLevel(db, K)).toBe(1);
      // Another brand sees none of it.
      expect(getTrustLevel(db, { ...K, brand_id: 'knits' })).toBe(1);
    });

    it('a pinned type stays at 1 under (*, *) at 3', () => {
      promoteTrust(db, W('*', '*'), 3, 'robert', NOW);
      expect(getTrustLevel(db, { ...K, action_type: 'ad_launch' })).toBe(1);
    });

    it('a rejection under a wildcard writes the exact row to 1 and reports the demotion', () => {
      promoteTrust(db, W('*', '*'), 2, 'robert', NOW);
      expect(getTrustRow(db, K)).toBeUndefined();
      expect(recordTrustDecision(db, K, 'rejected', NOW)).toEqual({ demoted: true });
      expect(getTrustRow(db, K)).toMatchObject({ level: 1, rejected: 1, last_change_by: 'auto-demote' });
      expect(getTrustLevel(db, K)).toBe(1);
      expect(getTrustRow(db, W('*', '*'))!.level).toBe(2);
    });

    it('an approval under a wildcard seeds the exact row at the effective level', () => {
      promoteTrust(db, W(K.agent, '*'), 3, 'robert', NOW);
      recordTrustDecision(db, K, 'approved', NOW);
      expect(getTrustRow(db, K)).toMatchObject({ level: 3, approved_as_proposed: 1 });
      expect(getTrustLevel(db, K)).toBe(3);
    });
  });
});

describe('trust reader (GET /spine/admin/trust)', () => {
  it('returns every row with pinned set for a pinned action type and not for an unpinned one', () => {
    const db = new Database(':memory:'); initializeSchema(db);
    promoteTrust(db, K, 2, 'robert', NOW);
    promoteTrust(db, { agent: 'designer', brand_id: 'knits', action_type: 'fabric_pick' }, 1, 'robert', NOW);
    expect(listAdminTrust(db)).toEqual([
      { agent: 'designer', brand_id: 'knits', action_type: 'fabric_pick', level: 1, pinned: true },
      { agent: 'marketing-manager', brand_id: 'dearborn-denim', action_type: 'creative_request', level: 2, pinned: false },
    ]);
    db.close();
  });
});
