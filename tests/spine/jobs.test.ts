import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema } from '../../src/db/schema.js';
import { insertProposal } from '../../src/db/proposal-queries.js';
import { insertEvent } from '../../src/db/event-queries.js';
import { upsertRun } from '../../src/db/run-index-queries.js';
import { recordTrustDecision, promoteTrust } from '../../src/db/trust-queries.js';
import { runExpirySweep, buildTrustMonthlySummary, decideOsWatch, osWatchNotice, runOsWatch } from '../../src/spine/jobs.js';
import { storeOsSnapshot, type OsSnapshotBody } from '../../src/spine/os-store.js';

const NOW = '2026-09-08T10:00:00.000Z';

describe('spine jobs', () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(':memory:'); initializeSchema(db); });
  afterEach(() => db.close());

  it('expiry sweep expires, lists stale events and failed runs, and returns a report or null', () => {
    expect(runExpirySweep(db, NOW)).toBeNull(); // nothing to say
    insertProposal(db, { agent: 'a', brand_id: 'b', action_type: 'noop', action_payload: { hand: 'h', method: 'POST', path: '/', body: {} }, reason: 'r', evidence: {}, cost_usd: 0, reversible: true, level_required: 1, expires_at: '2026-09-08T00:00:00.000Z' }, '2026-09-06T00:00:00.000Z');
    insertEvent(db, { source_hand: 'h', brand_id: 'b', event_type: 'old', payload: {}, urgent: false }, '2026-08-20T00:00:00.000Z');
    upsertRun(db, { run_id: 'r1', agent: 'finance', brand_id: 'b', skill_commit: 'c', model: 'm', started_at: '2026-09-08T06:00:00.000Z', finished_at: '2026-09-08T06:01:00.000Z', outcome: 'hand_error', notes: 'quickbooks 500' });
    const report = runExpirySweep(db, NOW)!;
    expect(report).toContain('Expired 1 proposal');
    expect(report).toContain('a noop');
    expect(report).toContain('1 event undrained > 7d');
    expect(report).toContain('finance r1 hand_error');
    expect(runExpirySweep(db, NOW)).toContain('1 event undrained'); // events still stale, proposal no longer listed
  });

  it('expiry sweep caps each list at 10 and says how many more', () => {
    for (let i = 0; i < 12; i++) {
      insertProposal(db, { agent: 'a', brand_id: 'b', action_type: 'noop', action_payload: { hand: 'h', method: 'POST', path: `/p${i}`, body: {} }, reason: 'r', evidence: {}, cost_usd: 0, reversible: true, level_required: 1, expires_at: '2026-09-08T00:00:00.000Z' }, '2026-09-06T00:00:00.000Z');
    }
    const report = runExpirySweep(db, NOW)!;
    expect(report).toContain('Expired 12 proposals unanswered:');
    expect(report.split('\n').filter((l) => l.startsWith('  #'))).toHaveLength(10);
    expect(report).toContain('  …and 2 more');
  });

  it('expiry sweep tells the filer once per expired opted-in proposal, notes included', () => {
    const file = (action_type: string, hand: string, body: Record<string, unknown>, expires_at: string) =>
      insertProposal(db, { agent: 'kanban-purchaser', brand_id: 'b', action_type, action_payload: { hand, method: 'POST', path: '/x', body }, reason: 'r', evidence: { decision_events: true }, cost_usd: 0, reversible: false, level_required: 1, expires_at }, '2026-09-06T00:00:00.000Z').id;
    const a = file('po_draft', 'kanban-purchaser', { id: 1, fingerprint: 'f1' }, '2026-09-08T00:00:00.000Z');
    const b = file('po_draft_over_threshold', 'kanban-purchaser', { id: 2, fingerprint: 'f2' }, '2026-09-08T00:00:00.000Z');
    const n = file('purchasing_alert', 'notes', { title: 't', summary: 's' }, '2026-09-08T00:00:00.000Z');
    file('po_draft', 'kanban-purchaser', { id: 3 }, '2026-09-10T00:00:00.000Z'); // not yet expired
    runExpirySweep(db, NOW);
    runExpirySweep(db, NOW); // nothing new expires, nothing new emitted
    const rows = db.prepare('SELECT event_type, source_hand, urgent, received_at, payload FROM spine_events ORDER BY id').all() as Array<{ event_type: string; source_hand: string; urgent: number; received_at: string; payload: string }>;
    expect(rows.map((r) => [r.event_type, r.source_hand, r.urgent, r.received_at])).toEqual([
      ['po_draft_expired', 'spine', 0, NOW],
      ['po_draft_over_threshold_expired', 'spine', 0, NOW],
      ['purchasing_alert_expired', 'spine', 0, NOW],
    ]);
    expect(JSON.parse(rows[0]!.payload)).toEqual({ proposal_id: a, agent: 'kanban-purchaser', action_type: 'po_draft', hand: 'kanban-purchaser', path: '/x', decided_by: null, id: 1, fingerprint: 'f1' });
    expect(JSON.parse(rows[1]!.payload)).toMatchObject({ proposal_id: b, decided_by: null, id: 2 });
    expect(JSON.parse(rows[2]!.payload)).toMatchObject({ proposal_id: n, hand: 'notes', title: 't' });
  });

  it('expiry sweep emits nothing for a proposal that did not opt in', () => {
    for (const evidence of [{}, { decision_events: 'true' }, { decision_events: false }]) {
      insertProposal(db, { agent: 'a', brand_id: 'b', action_type: 'po_draft', action_payload: { hand: 'h', method: 'POST', path: '/', body: { evidence } }, reason: 'r', evidence, cost_usd: 0, reversible: false, level_required: 1, expires_at: '2026-09-08T00:00:00.000Z' }, '2026-09-06T00:00:00.000Z');
    }
    expect(runExpirySweep(db, NOW)).toContain('Expired 3 proposals');
    expect(db.prepare('SELECT COUNT(*) AS n FROM spine_events').get()).toEqual({ n: 0 });
  });

  it('monthly summary groups by agent with counts and level, or null when quiet', () => {
    expect(buildTrustMonthlySummary(db, '2026-09-01T00:00:00.000Z')).toBeNull();
    const k = { agent: 'marketing-manager', brand_id: 'b', action_type: 'creative_request' };
    recordTrustDecision(db, k, 'approved', '2026-09-05T00:00:00.000Z');
    recordTrustDecision(db, k, 'approved', '2026-09-06T00:00:00.000Z');
    recordTrustDecision(db, k, 'approved_with_edit', '2026-09-07T00:00:00.000Z');
    promoteTrust(db, { ...k, action_type: 'noop' }, 2, 'robert', '2026-09-07T00:00:00.000Z');
    const s = buildTrustMonthlySummary(db, '2026-09-01T00:00:00.000Z')!;
    expect(s).toContain('marketing-manager');
    expect(s).toContain('creative_request L1 · 2 as proposed · 1 edited · 0 rejected');
    expect(s).toContain('noop L2');
    expect(s).toContain('Reply "promote <agent> <action> <level>"');
  });
});

describe('Mac mini watch (Company OS 0.3)', () => {
  const T0 = '2026-12-02T15:02:00.000Z'; // 09:02 CT
  const BOOT = '2026-11-28T15:02:00.000Z';
  const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();

  it('is silent before any snapshot has ever arrived', () => {
    expect(decideOsWatch({ latest: null, open: null, nowIso: at(600) })).toEqual({ action: 'none' });
  });

  it('posts one silent notice once the latest snapshot is over 15 minutes old', () => {
    const latest = { received_at: T0, boot_time: BOOT };
    expect(decideOsWatch({ latest, open: null, nowIso: at(15) })).toEqual({ action: 'none' });
    const d = decideOsWatch({ latest, open: null, nowIso: at(16) });
    expect(d).toEqual({ action: 'silent', last_received_at: T0 });
    expect(osWatchNotice(d as Exclude<typeof d, { action: 'none' }>, at(16)).message)
      .toBe('No report from the Mac mini since 09:02. Scheduled agents and the Chief desk are not running.');
  });

  it('does not repeat while the same silence lasts', () => {
    const latest = { received_at: T0, boot_time: BOOT };
    const open = { last_received_at: T0, boot_time: BOOT };
    expect(decideOsWatch({ latest, open, nowIso: at(20) })).toEqual({ action: 'none' });
    expect(decideOsWatch({ latest, open, nowIso: at(600) })).toEqual({ action: 'none' });
  });

  it('posts one back notice when a snapshot arrives again, and says restarted when boot_time changed', () => {
    const open = { last_received_at: T0, boot_time: BOOT };
    const same = decideOsWatch({ latest: { received_at: at(40), boot_time: BOOT }, open, nowIso: at(41) });
    expect(same).toMatchObject({ action: 'back', restarted: false });
    expect(osWatchNotice(same as Exclude<typeof same, { action: 'none' }>, at(41)).message)
      .toBe('The Mac mini is reporting again at 09:42; it was silent after 09:02.');
    const rebooted = decideOsWatch({ latest: { received_at: at(40), boot_time: at(38) }, open, nowIso: at(41) });
    expect(rebooted).toMatchObject({ action: 'back', restarted: true });
    expect(osWatchNotice(rebooted as Exclude<typeof rebooted, { action: 'none' }>, at(41)).message)
      .toBe('The Mac mini is reporting again at 09:42; it was silent after 09:02. It restarted (start-up time 09:40).');
  });

  it('over the stored state: exactly one silent notice and one back notice to Chief, plain notify, no card', () => {
    const db = new Database(':memory:'); initializeSchema(db);
    const body = (boot: string) => ({ host: 'mac-mini', at: T0, boot_time: boot, fleet: {}, todo: [], inflight: [], projects: [], plan: {} }) as OsSnapshotBody;
    expect(runOsWatch(db, at(60))).toBeNull(); // no snapshot ever
    storeOsSnapshot(db, body(BOOT), 100, T0);
    expect(runOsWatch(db, at(5))).toBeNull();
    const silent = runOsWatch(db, at(20));
    expect(silent).not.toBeNull();
    expect(runOsWatch(db, at(25))).toBeNull();
    expect(runOsWatch(db, at(90))).toBeNull();
    storeOsSnapshot(db, body(at(92)), 100, at(95));
    const back = runOsWatch(db, at(95));
    expect(back).not.toBeNull();
    expect(runOsWatch(db, at(100))).toBeNull();
    const events = db.prepare("SELECT event_type, source_hand, payload FROM spine_events ORDER BY id").all() as { event_type: string; source_hand: string; payload: string }[];
    expect(events.map((e) => e.event_type)).toEqual(['grok_task_chief', 'grok_task_chief']);
    const [p1, p2] = events.map((e) => JSON.parse(e.payload));
    expect(p1).toMatchObject({ kind: 'notify', notify: true, reply_type: null, filed_by: 'mcsecretary', args: { audience: 'for_rob', title: 'Mac mini silent' } });
    expect(p2.args.message).toBe('The Mac mini is reporting again at 10:37; it was silent after 09:02. It restarted (start-up time 10:34).');
    expect(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()).toEqual({ n: 0 });
    // A second silence after the return is a new notice.
    expect(runOsWatch(db, at(111))).not.toBeNull();
    db.close();
  });
});
