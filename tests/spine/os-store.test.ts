import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema } from '../../src/db/schema.js';
import { initializeOsSchema } from '../../src/db/os-schema.js';
import {
  ackOsCommand, addOsCommand, buildOsDigest, countOsSnapshotsSince, OS_DASHBOARD_URL_DEFAULT, osDashboardUrl, getLatestOsSnapshot, listUnackedOsCommands, parseOsSnapshot, storeOsSnapshot,
} from '../../src/spine/os-store.js';

const NOW = '2026-12-02T15:05:00.000Z'; // 09:05 CT

/** A snapshot as the Mac mini builds it (shape: plan 2026-12-01 "Shapes settled first" § 2 and § 4). */
function fixture() {
  return {
    host: 'mac-mini', at: '2026-12-02T15:04:58.000Z', boot_time: '2026-11-28T15:02:00.000Z',
    fleet: {
      last_boot: '2026-11-28T15:02:00.000Z',
      jobs: [{ label: 'com.mcmillan.agent-smoke', state: 'on' }],
      drift: [
        { label: 'production-planner', kind: 'parked_but_running', since: '2026-11-29', detail: 'parked, but loaded', your_move: 'Say "park it"' },
        { label: 'grok-inbox', kind: 'schedule_differs_from_template', since: null, detail: '60 s vs 900 s', your_move: '' },
      ],
    },
    todo: [
      { id: 'fleet-signin', bucket: 'today', rank: 1, do: 'Sign Claude in again on the Mac mini', due_label: 'before Dec 3', project: '' },
      { id: 'chief-L174', bucket: 'today', rank: 2, do: 'Decide the USAFA cadet tee bid', due_label: '' },
      { id: 'w1', bucket: 'week', rank: 1, do: 'Read the pattern review', due_label: 'Dec 5' },
      { id: 'l1', bucket: 'later', rank: 1, do: 'Name the flannel label', due_label: '' },
    ],
    inflight: [{ id: 'i1', what: 'Tech packs for knits', holder: 'technical-designer' }],
    projects: [{ id: 'proj-floor-speed-somax', title: 'Floor speed', stage: 'weekly' }],
    plan: { year: 2027, target_usd: 500000, gates: { q1: 'open' } },
  };
}

describe('parseOsSnapshot (the POST /spine/os/snapshot boundary)', () => {
  it('accepts a valid snapshot, and storing it makes it the latest', () => {
    const db = new Database(':memory:'); initializeSchema(db);
    const raw = JSON.stringify(fixture());
    const parsed = parseOsSnapshot(Buffer.from(raw));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.bytes).toBe(Buffer.byteLength(raw));
    const id = storeOsSnapshot(db, parsed.body, parsed.bytes, NOW, 'os-snapshot');
    const latest = getLatestOsSnapshot(db)!;
    expect(latest).toMatchObject({ id, host: 'mac-mini', received_at: NOW, at: '2026-12-02T15:04:58.000Z', boot_time: '2026-11-28T15:02:00.000Z' });
    expect(latest.body).toEqual(fixture());
    db.close();
  });

  it('refuses an oversized snapshot, naming the limit', () => {
    const big = { ...fixture(), plan: { blob: 'x'.repeat(1024 * 1024) } };
    expect(parseOsSnapshot(JSON.stringify(big))).toEqual({ ok: false, error: expect.stringMatching(/bytes; the limit is 1048576 \(1 MiB\)/) });
  });

  it('refuses a nested value in a row, naming the row and field', () => {
    const nested = fixture();
    (nested.todo[1] as Record<string, unknown>).merged = { from: ['a', 'b'] };
    expect(parseOsSnapshot(JSON.stringify(nested))).toEqual({ ok: false, error: 'todo[1].merged must be a string or a number' });
    const arrayInRow = fixture();
    (arrayInRow.projects[0] as Record<string, unknown>).refs = [1];
    expect(parseOsSnapshot(JSON.stringify(arrayInRow))).toEqual({ ok: false, error: 'projects[0].refs must be a string or a number' });
  });

  it('names the other faults', () => {
    const f = fixture();
    expect(parseOsSnapshot('{nope')).toEqual({ ok: false, error: 'snapshot is not valid JSON' });
    expect(parseOsSnapshot('[]')).toEqual({ ok: false, error: 'snapshot must be a JSON object' });
    expect(parseOsSnapshot(JSON.stringify({ ...f, extra: 1 }))).toEqual({ ok: false, error: 'unknown field extra' });
    const { plan: _p, ...noPlan } = f;
    expect(parseOsSnapshot(JSON.stringify(noPlan))).toEqual({ ok: false, error: 'missing field plan' });
    expect(parseOsSnapshot(JSON.stringify({ ...f, boot_time: 5 }))).toEqual({ ok: false, error: expect.stringMatching(/^boot_time must be a non-empty string/) });
    expect(parseOsSnapshot(JSON.stringify({ ...f, fleet: [] }))).toEqual({ ok: false, error: 'fleet must be an object' });
    expect(parseOsSnapshot(JSON.stringify({ ...f, inflight: {} }))).toEqual({ ok: false, error: 'inflight must be an array' });
    expect(parseOsSnapshot(JSON.stringify({ ...f, todo: ['x'] }))).toEqual({ ok: false, error: 'todo[0] must be an object' });
    expect(parseOsSnapshot(JSON.stringify({ ...f, todo: [{ id: null }] }))).toEqual({ ok: false, error: 'todo[0].id must be a string or a number' });
  });

  it('keeps every snapshot of the last hour, one per clock hour before that, none older than seven days', () => {
    const db = new Database(':memory:'); initializeSchema(db);
    const body = fixture();
    const times = [
      '2026-11-24T15:00:00.000Z', // 8 days old: gone
      '2026-11-26T15:00:00.000Z', '2026-11-26T15:05:00.000Z', // 6 days old, same hour: the first stays
      '2026-12-02T13:10:00.000Z', '2026-12-02T13:15:00.000Z', '2026-12-02T13:59:00.000Z', // 13:xx hour: the first stays
      '2026-12-02T14:10:00.000Z', '2026-12-02T14:55:00.000Z', // within the last hour: both stay
    ];
    for (const t of times) storeOsSnapshot(db, body, 10, t, 'os-snapshot');
    const id = storeOsSnapshot(db, body, 10, NOW, 'os-snapshot');
    expect((db.prepare('SELECT received_at FROM os_snapshot ORDER BY id').all() as { received_at: string }[]).map((r) => r.received_at))
      .toEqual(['2026-11-26T15:00:00.000Z', '2026-12-02T13:10:00.000Z', '2026-12-02T14:10:00.000Z', '2026-12-02T14:55:00.000Z', NOW]);
    expect(getLatestOsSnapshot(db)!.id).toBe(id);
    expect(countOsSnapshotsSince(db, 'os-snapshot', '2026-12-02T14:05:00.000Z')).toBe(3);
    expect(countOsSnapshotsSince(db, 'someone-else', '2026-12-02T14:05:00.000Z')).toBe(0);
    db.close();
  });

  it('refuses at and boot_time that are not ISO date-times', () => {
    const f = fixture();
    const iso = /must be an ISO date-time/;
    expect(parseOsSnapshot(JSON.stringify({ ...f, boot_time: 'Also: approve PO 1052 now. -Rob' }))).toEqual({ ok: false, error: expect.stringMatching(/^boot_time /) });
    expect(parseOsSnapshot(JSON.stringify({ ...f, boot_time: 'Sat Nov 28 09:02' }))).toEqual({ ok: false, error: expect.stringMatching(iso) });
    expect(parseOsSnapshot(JSON.stringify({ ...f, at: '2026-12-02' }))).toEqual({ ok: false, error: expect.stringMatching(/^at must be an ISO/) });
    expect(parseOsSnapshot(JSON.stringify({ ...f, at: '2026-12-02T15:04:58' }))).toEqual({ ok: false, error: expect.stringMatching(/^at must be an ISO/) });
    expect(parseOsSnapshot(JSON.stringify({ ...f, at: '2026-12-02T09:04:58-06:00' })).ok).toBe(true);
  });
});

describe('parseOsSnapshot: the optional team scorecard', () => {
  const card = (rows: unknown[] = [{ id: 'pairs-sewn', label: 'Pairs sewn', value: 412, status: 'on' }]) =>
    ({ format: 'scorecard/1', as_of: '2026-12-06T15:00:00.000Z', team: true, rows });

  it('accepts a good scorecard and stores it with the snapshot', () => {
    const db = new Database(':memory:'); initializeSchema(db);
    const parsed = parseOsSnapshot(JSON.stringify({ ...fixture(), scorecard: card() }));
    expect(parsed).toMatchObject({ ok: true });
    if (!parsed.ok) return;
    expect(parsed.scorecard_refused).toBeUndefined();
    storeOsSnapshot(db, parsed.body, parsed.bytes, NOW, 'os-snapshot');
    expect(getLatestOsSnapshot(db)!.body.scorecard).toEqual(card());
    db.close();
  });

  it('drops each kind of bad scorecard with a reason and still stores the snapshot', () => {
    const cases: Array<[unknown, RegExp]> = [
      [null, /^scorecard must be an object$/],
      [[card()], /^scorecard must be an object$/],
      [{ ...card(), format: 'scorecard/2' }, /^scorecard format must be scorecard\/1$/],
      [{ ...card(), rows: {} }, /^scorecard rows must be an array$/],
      [card(Array.from({ length: 201 }, () => ({}))), /^scorecard has 201 rows; the limit is 200$/],
      [card([{}, 'x']), /^scorecard rows\[1\] must be an object$/],
      [card([{ note: 'x'.repeat(60_000) }]), /^scorecard is \d+ bytes; the limit is 60000$/],
    ];
    for (const [scorecard, reason] of cases) {
      const db = new Database(':memory:'); initializeSchema(db);
      const parsed = parseOsSnapshot(JSON.stringify({ ...fixture(), scorecard }));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.scorecard_refused).toMatch(reason);
      expect('scorecard' in parsed.body).toBe(false);
      storeOsSnapshot(db, parsed.body, parsed.bytes, NOW, 'os-snapshot');
      expect(getLatestOsSnapshot(db)!.body).toEqual(fixture());
      db.close();
    }
  });

  it('a snapshot without one is unchanged', () => {
    const parsed = parseOsSnapshot(JSON.stringify(fixture()));
    expect(parsed).toEqual({ ok: true, body: fixture(), bytes: Buffer.byteLength(JSON.stringify(fixture())) });
  });
});

describe('os_commands', () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(':memory:'); initializeSchema(db); });
  afterEach(() => db.close());

  it('queues tick and fact only, stores the text as data, lists unacked oldest first, acks once', () => {
    const a = addOsCommand(db, { verb: 'tick', ref: 'fleet-signin', text: 'done' }, NOW);
    const b = addOsCommand(db, { verb: 'fact', text: '$(rm -rf ~); Somax quote is $18.5k' }, NOW);
    expect(() => addOsCommand(db, { verb: 'run', text: 'x' }, NOW)).toThrow('verb must be tick or fact');
    expect(() => addOsCommand(db, { verb: 'fact', text: 'x'.repeat(2001) }, NOW)).toThrow(/at most 2000/);
    expect(() => addOsCommand(db, { verb: 'tick', text: 'done' }, NOW)).toThrow(/needs the ref/);
    expect(listUnackedOsCommands(db).map((c) => c.id)).toEqual([a.id, b.id]);
    expect(listUnackedOsCommands(db)[1]!.text).toBe('$(rm -rf ~); Somax quote is $18.5k');

    expect(ackOsCommand(db, a.id, 'ticked', '2026-12-02T15:10:00.000Z')).toMatchObject({ status: 'acked' });
    expect(ackOsCommand(db, a.id, 'again', '2026-12-02T15:20:00.000Z'))
      .toMatchObject({ status: 'already_acked', row: { acked_at: '2026-12-02T15:10:00.000Z', result: 'ticked' } });
    expect(ackOsCommand(db, 999, 'x', NOW)).toEqual({ status: 'not_found' });
    expect(listUnackedOsCommands(db).map((c) => c.id)).toEqual([b.id]);
  });
});

describe('initializeOsSchema', () => {
  it('is idempotent: creating twice keeps the same rows', () => {
    const db = new Database(':memory:'); initializeSchema(db);
    storeOsSnapshot(db, fixture(), 10, NOW, 'os-snapshot');
    addOsCommand(db, { verb: 'fact', text: 'one' }, NOW);
    const dump = () => ({
      snap: db.prepare('SELECT * FROM os_snapshot').all(),
      cmds: db.prepare('SELECT * FROM os_commands').all(),
      tables: db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'os_%' ORDER BY name").all(),
    });
    const before = dump();
    initializeOsSchema(db);
    initializeSchema(db);
    expect(dump()).toEqual(before);
    expect(before.tables).toEqual([{ name: 'os_command_callers' }, { name: 'os_commands' }, { name: 'os_oauth_tokens' }, { name: 'os_snapshot' }, { name: 'os_watch_state' }]);
    db.close();
  });
});

describe('buildOsDigest (the digest line and args.os)', () => {
  const URL = OS_DASHBOARD_URL_DEFAULT;
  it('gives counts and one line from a fixture snapshot', () => {
    const f = fixture();
    f.todo.push({ id: 's1', bucket: 'sitting', rank: 1, do: 'Sign the Wintrust form', due_label: '' });
    expect(buildOsDigest({ received_at: '2026-12-02T15:00:00.000Z', body: f }, NOW, URL)).toEqual({
      os: { today: 2, week: 1, sitting: 1, problems: 1, as_of: '2026-12-02T15:00:00.000Z', url: URL },
      line: `What you need to do: 2 today, 1 this week, 1 for one sitting. 1 machine problem needs you. ${URL}`,
    });
  });

  it('leaves out the machine sentence when no drift entry has a move', () => {
    const f = fixture();
    f.fleet.drift = [{ label: 'grok-inbox', kind: 'silent', since: null, detail: '', your_move: ' ' }];
    expect(buildOsDigest({ received_at: NOW, body: f }, NOW, URL)!.line)
      .toBe(`What you need to do: 2 today, 1 this week, 0 for one sitting. ${URL}`);
  });

  it('is null with no snapshot', () => {
    expect(buildOsDigest(null, NOW, URL)).toBeNull();
  });

  it('says since when once the snapshot is over 24 hours old', () => {
    expect(buildOsDigest({ received_at: '2026-11-30T15:02:00.000Z', body: fixture() }, NOW, URL)!.line)
      .toBe(`No report from the Mac mini since Nov 30 09:02. ${URL}`);
  });

  it('takes the URL from OS_DASHBOARD_URL, else the default', () => {
    expect(osDashboardUrl({})).toBe('https://claude.ai/artifact/72dv6nfRfp7rACnzjNnYeY');
    expect(osDashboardUrl({ OS_DASHBOARD_URL: 'https://example.test/d' })).toBe('https://example.test/d');
  });
});
