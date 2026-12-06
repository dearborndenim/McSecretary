/**
 * Company OS store (claude_code plan docs/superpowers/plans/2026-12-01-company-os-build-plan.md,
 * package 0.3, "Shapes settled first" § 4). The Mac mini posts one snapshot every five minutes
 * (`POST /spine/os/snapshot`, the report-in); McSecretary keeps the latest plus seven days.
 * Dashboard presses queue in `os_commands` (verbs `tick` and `fact` only); the Mac mini drains
 * them. Command text is stored as data and never interpreted or run here.
 *
 * Routes live in api-routes.ts behind the `os_snapshot` AGENT_POLICY flag (only an entry can
 * grant it). `getLatestOsSnapshot` and `addOsCommand` are for a later connector package; they
 * have no public route of their own.
 */
import type Database from 'better-sqlite3';
import { TIMEZONE } from '../calendar/types.js';
import { cap, isPlainObject } from './json-object.js';

export const OS_SNAPSHOT_MAX_BYTES = 1024 * 1024;
export const OS_HISTORY_DAYS = 7;
/** Every snapshot is kept for this long; older ones are thinned to one per clock hour (UTC). */
export const OS_FULL_HISTORY_MS = 3_600_000;
/** Accepted snapshots per key per hour (the Mac mini sends 12); the next one is a 429. */
export const OS_SNAPSHOTS_PER_HOUR = 30;
/** A strict ISO 8601 date-time with a zone (what the sender's toISOString() gives). */
const ISO_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;
export const OS_COMMAND_TEXT_MAX = 2000;
export const OS_COMMAND_REF_MAX = 200;
export const OS_ACK_RESULT_MAX = 2000;
export const OS_UNACKED_LIMIT = 200;
export const OS_COMMAND_VERBS = ['tick', 'fact'] as const;
export type OsCommandVerb = typeof OS_COMMAND_VERBS[number];

const SNAPSHOT_FIELDS = ['host', 'at', 'boot_time', 'fleet', 'todo', 'inflight', 'projects', 'plan'] as const;
const STRING_FIELDS = ['host', 'at', 'boot_time'] as const;
const OBJECT_FIELDS = ['fleet', 'plan'] as const;
const ROW_FIELDS = ['todo', 'inflight', 'projects'] as const;
const STRING_FIELD_MAX = 200;
/** The optional team scorecard (claude_code spec 2026-12-06-board-scorecard, package S3b). */
const OPTIONAL_FIELDS = ['scorecard'] as const;
export const OS_SCORECARD_FORMAT = 'scorecard/1';
export const OS_SCORECARD_MAX_ROWS = 200;
export const OS_SCORECARD_MAX_BYTES = 60_000;

export interface OsSnapshotBody {
  host: string;
  at: string;
  boot_time: string;
  fleet: Record<string, unknown>;
  todo: Array<Record<string, string | number>>;
  inflight: Array<Record<string, string | number>>;
  projects: Array<Record<string, string | number>>;
  plan: Record<string, unknown>;
  /** The team scorecard (`scorecard/1`), only when it passed `checkScorecard`. */
  scorecard?: Record<string, unknown>;
}

export type ParsedOsSnapshot =
  | { ok: true; body: OsSnapshotBody; bytes: number; scorecard_refused?: string }
  | { ok: false; error: string };

/**
 * The optional `scorecard` field: a plain object with `format` `scorecard/1`, `rows` an array of at
 * most 200 plain objects, at most 60,000 bytes serialized. Returns the reason it is refused, or null.
 * A refused scorecard is dropped; it never refuses the snapshot.
 */
export function checkScorecard(v: unknown): string | null {
  if (!isPlainObject(v)) return 'scorecard must be an object';
  if (v.format !== OS_SCORECARD_FORMAT) return `scorecard format must be ${OS_SCORECARD_FORMAT}`;
  const rows = v.rows;
  if (!Array.isArray(rows)) return 'scorecard rows must be an array';
  if (rows.length > OS_SCORECARD_MAX_ROWS) return `scorecard has ${rows.length} rows; the limit is ${OS_SCORECARD_MAX_ROWS}`;
  for (let i = 0; i < rows.length; i++) {
    if (!isPlainObject(rows[i])) return `scorecard rows[${i}] must be an object`;
  }
  const bytes = Buffer.byteLength(JSON.stringify(v), 'utf8');
  if (bytes > OS_SCORECARD_MAX_BYTES) return `scorecard is ${bytes} bytes; the limit is ${OS_SCORECARD_MAX_BYTES}`;
  return null;
}

/**
 * The boundary check for `POST /spine/os/snapshot`. `raw` is the request body as received.
 * Every fault is named: over 1 MiB, not JSON, not an object, an unknown or missing field,
 * host/at/boot_time not a non-empty string (≤ 200 chars), at/boot_time not an ISO date-time with
 * a zone, fleet/plan not an object,
 * todo/inflight/projects not an array of flat objects whose values are strings or finite numbers.
 * The optional `scorecard` is checked last; a bad one is dropped and named in `scorecard_refused`.
 */
export function parseOsSnapshot(raw: Buffer | string): ParsedOsSnapshot {
  const bytes = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.length;
  if (bytes > OS_SNAPSHOT_MAX_BYTES) return { ok: false, error: `snapshot is ${bytes} bytes; the limit is ${OS_SNAPSHOT_MAX_BYTES} (1 MiB)` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    return { ok: false, error: 'snapshot is not valid JSON' };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: 'snapshot must be a JSON object' };
  for (const k of Object.keys(parsed)) {
    if (!(SNAPSHOT_FIELDS as readonly string[]).includes(k) && !(OPTIONAL_FIELDS as readonly string[]).includes(k)) return { ok: false, error: `unknown field ${cap(k, 64)}` };
  }
  for (const k of SNAPSHOT_FIELDS) {
    if (!(k in parsed)) return { ok: false, error: `missing field ${k}` };
  }
  for (const k of STRING_FIELDS) {
    const v = parsed[k];
    if (typeof v !== 'string' || v.length === 0 || v.length > STRING_FIELD_MAX) {
      return { ok: false, error: `${k} must be a non-empty string of at most ${STRING_FIELD_MAX} characters` };
    }
  }
  for (const k of ['at', 'boot_time'] as const) {
    const v = parsed[k] as string;
    if (!ISO_DATE_TIME_RE.test(v) || Number.isNaN(Date.parse(v))) return { ok: false, error: `${k} must be an ISO date-time such as 2026-12-02T15:04:58.000Z` };
  }
  for (const k of OBJECT_FIELDS) {
    if (!isPlainObject(parsed[k])) return { ok: false, error: `${k} must be an object` };
  }
  for (const k of ROW_FIELDS) {
    const rows = parsed[k];
    if (!Array.isArray(rows)) return { ok: false, error: `${k} must be an array` };
    for (let i = 0; i < rows.length; i++) {
      const row: unknown = rows[i];
      if (!isPlainObject(row)) return { ok: false, error: `${k}[${i}] must be an object` };
      for (const [field, v] of Object.entries(row)) {
        const flat = typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
        if (!flat) return { ok: false, error: `${k}[${i}].${cap(field, 64)} must be a string or a number` };
      }
    }
  }
  const body = parsed as unknown as OsSnapshotBody;
  if (!('scorecard' in parsed)) return { ok: true, body, bytes };
  const refused = checkScorecard(parsed.scorecard);
  if (refused === null) return { ok: true, body, bytes };
  const { scorecard: _dropped, ...kept } = body;
  return { ok: true, body: kept, bytes, scorecard_refused: refused };
}

/**
 * Store a validated snapshot and prune: every snapshot of the last hour stays, older ones are thinned
 * to the first of each clock hour (UTC), and none older than seven days is kept. The new row always stays.
 */
export function storeOsSnapshot(
  db: Database.Database, body: OsSnapshotBody, bytes: number, nowIso: string, postedBy: string,
): number {
  const now = Date.parse(nowIso);
  const weekAgo = new Date(now - OS_HISTORY_DAYS * 86_400_000).toISOString();
  const hourAgo = new Date(now - OS_FULL_HISTORY_MS).toISOString();
  return db.transaction(() => {
    const id = Number(db.prepare(
      'INSERT INTO os_snapshot (host, received_at, at, boot_time, body, bytes, posted_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(body.host, nowIso, body.at, body.boot_time, JSON.stringify(body), bytes, postedBy).lastInsertRowid);
    db.prepare('DELETE FROM os_snapshot WHERE received_at < ? AND id <> ?').run(weekAgo, id);
    db.prepare(`DELETE FROM os_snapshot WHERE id <> ? AND received_at < ? AND id NOT IN (
      SELECT MIN(id) FROM os_snapshot WHERE received_at < ? GROUP BY substr(received_at, 1, 13))`).run(id, hourAgo, hourAgo);
    return id;
  })();
}

/** Snapshots this key had accepted in the hour before `nowIso` (the hourly cap). */
export function countOsSnapshotsSince(db: Database.Database, postedBy: string, sinceIso: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM os_snapshot WHERE posted_by = ? AND received_at >= ?').get(postedBy, sinceIso) as { n: number }).n;
}

/**
 * Record one authenticated post to /spine/os/snapshot (accepted, refused or over the cap) as the
 * Mac mini's last contact. A refusal also keeps its status and fault text (field names only, never
 * values from the body).
 */
export function recordOsContact(db: Database.Database, nowIso: string, status: number, error: string | null): void {
  db.prepare(`INSERT INTO os_watch_state (id, last_contact_at, last_contact_status, last_refusal_at, last_refusal_error, updated_at)
    VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET last_contact_at = excluded.last_contact_at, last_contact_status = excluded.last_contact_status,
      last_refusal_at = COALESCE(excluded.last_refusal_at, os_watch_state.last_refusal_at),
      last_refusal_error = COALESCE(excluded.last_refusal_error, os_watch_state.last_refusal_error),
      updated_at = excluded.updated_at`)
    .run(nowIso, status, error === null ? null : nowIso, error === null ? null : cap(error, 300), nowIso);
}

export interface OsSnapshotRow {
  id: number;
  host: string;
  received_at: string;
  at: string;
  boot_time: string;
  bytes: number;
  body: OsSnapshotBody;
}

/** The newest snapshot (by id), body parsed, or null before the first one ever arrives. */
export function getLatestOsSnapshot(db: Database.Database): OsSnapshotRow | null {
  const row = db.prepare('SELECT * FROM os_snapshot ORDER BY id DESC LIMIT 1').get() as
    (Omit<OsSnapshotRow, 'body'> & { body: string }) | undefined;
  if (!row) return null;
  return { ...row, body: JSON.parse(row.body) as OsSnapshotBody };
}

export interface OsCommandRow {
  id: number;
  verb: OsCommandVerb;
  ref: string;
  text: string;
  created_at: string;
  acked_at: string | null;
  result: string | null;
}

/**
 * Queue one command for the Mac mini. `verb` must be `tick` or `fact`; `text` at most 2,000
 * characters; `ref` (the to-do row id a tick applies to; may be empty for a fact) at most 200.
 * Throws on anything else. The text is stored verbatim as data.
 */
export function addOsCommand(
  db: Database.Database, input: { verb: unknown; ref?: unknown; text: unknown }, nowIso: string,
): OsCommandRow {
  const { verb, text } = input;
  const ref = input.ref ?? '';
  if (typeof verb !== 'string' || !(OS_COMMAND_VERBS as readonly string[]).includes(verb)) throw new Error('verb must be tick or fact');
  if (typeof text !== 'string' || text.length > OS_COMMAND_TEXT_MAX) throw new Error(`text must be a string of at most ${OS_COMMAND_TEXT_MAX} characters`);
  if (typeof ref !== 'string' || ref.length > OS_COMMAND_REF_MAX) throw new Error(`ref must be a string of at most ${OS_COMMAND_REF_MAX} characters`);
  if (verb === 'tick' && ref.length === 0) throw new Error('a tick needs the ref of the row it applies to');
  const id = Number(db.prepare('INSERT INTO os_commands (verb, ref, text, created_at) VALUES (?, ?, ?, ?)')
    .run(verb, ref, text, nowIso).lastInsertRowid);
  return db.prepare('SELECT * FROM os_commands WHERE id = ?').get(id) as OsCommandRow;
}

/** Commands not yet acked, oldest first (at most OS_UNACKED_LIMIT). */
export function listUnackedOsCommands(db: Database.Database): OsCommandRow[] {
  return db.prepare('SELECT * FROM os_commands WHERE acked_at IS NULL ORDER BY id LIMIT ?').all(OS_UNACKED_LIMIT) as OsCommandRow[];
}

/** Ack one command. An already-acked command keeps its first ack and result. */
export function ackOsCommand(
  db: Database.Database, id: number, result: string, nowIso: string,
): { status: 'acked' | 'already_acked' | 'not_found'; row?: OsCommandRow } {
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM os_commands WHERE id = ?').get(id) as OsCommandRow | undefined;
    if (!row) return { status: 'not_found' as const };
    if (row.acked_at !== null) return { status: 'already_acked' as const, row };
    db.prepare('UPDATE os_commands SET acked_at = ?, result = ? WHERE id = ?').run(nowIso, result, id);
    return { status: 'acked' as const, row: { ...row, acked_at: nowIso, result } };
  })();
}

// ---------------------------------------------------------------------------
// Times, and the Chief digest's OS section
// ---------------------------------------------------------------------------

function ctParts(iso: string): { day: string; time: string } {
  const d = new Date(iso);
  return {
    day: new Intl.DateTimeFormat('en-US', { timeZone: TIMEZONE, month: 'short', day: 'numeric' }).format(d),
    time: new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d),
  };
}

/** Chicago time of `iso`: "09:02" when it is the same Chicago day as `nowIso`, else "Nov 30 09:02". */
export function ctLabel(iso: string, nowIso: string): string {
  if (Number.isNaN(Date.parse(iso))) return cap(iso, 40);
  const t = ctParts(iso);
  return t.day === ctParts(nowIso).day ? t.time : `${t.day} ${t.time}`;
}

export const OS_DIGEST_STALE_MS = 24 * 3_600_000;
/** Robert's dashboard ("What do I need to do"); env OS_DASHBOARD_URL overrides it. */
export const OS_DASHBOARD_URL_DEFAULT = 'https://claude.ai/artifact/72dv6nfRfp7rACnzjNnYeY';

export function osDashboardUrl(env: Record<string, string | undefined>): string {
  const v = env.OS_DASHBOARD_URL?.trim();
  return v ? v : OS_DASHBOARD_URL_DEFAULT;
}

export interface OsDigest {
  /** Structured counts for later use (`args.os`). */
  os: { today: number; week: number; sitting: number; problems: number; as_of: string; url: string };
  /** The ONE line appended to the digest's `message`. The list itself lives on the dashboard, never here. */
  line: string;
}

/**
 * The Chief digest's OS part, from the latest snapshot. No snapshot ever → null (the digest is
 * unchanged). Received within 24 hours → "What you need to do: N today, N this week, N for one
 * sitting. [N machine problem(s) need(s) you.] <url>". Older → "No report from the Mac mini since
 * <Chicago time>. <url>". `problems` = fleet.drift entries with a non-empty `your_move`.
 */
export function buildOsDigest(snap: Pick<OsSnapshotRow, 'received_at' | 'body'> | null, nowIso: string, url: string): OsDigest | null {
  if (!snap) return null;
  const { fleet, todo } = snap.body;
  const bucket = (b: string) => todo.filter((r) => r.bucket === b).length;
  const drift = Array.isArray(fleet.drift) ? fleet.drift : [];
  const problems = drift.filter((d) => isPlainObject(d) && typeof d.your_move === 'string' && d.your_move.trim() !== '').length;
  const os = { today: bucket('today'), week: bucket('week'), sitting: bucket('sitting'), problems, as_of: snap.received_at, url };
  if (Date.parse(nowIso) - Date.parse(snap.received_at) > OS_DIGEST_STALE_MS) {
    return { os, line: `No report from the Mac mini since ${ctLabel(snap.received_at, nowIso)}. ${url}` };
  }
  const machine = problems === 0 ? '' : ` ${problems} machine problem${problems === 1 ? ' needs' : 's need'} you.`;
  return { os, line: `What you need to do: ${os.today} today, ${os.week} this week, ${os.sitting} for one sitting.${machine} ${url}` };
}
