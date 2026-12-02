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

export const OS_SNAPSHOT_MAX_BYTES = 512 * 1024;
export const OS_HISTORY_DAYS = 7;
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

export interface OsSnapshotBody {
  host: string;
  at: string;
  boot_time: string;
  fleet: Record<string, unknown>;
  todo: Array<Record<string, string | number>>;
  inflight: Array<Record<string, string | number>>;
  projects: Array<Record<string, string | number>>;
  plan: Record<string, unknown>;
}

export type ParsedOsSnapshot = { ok: true; body: OsSnapshotBody; bytes: number } | { ok: false; error: string };

/**
 * The boundary check for `POST /spine/os/snapshot`. `raw` is the request body as received.
 * Every fault is named: over 512 KB, not JSON, not an object, an unknown or missing field,
 * host/at/boot_time not a non-empty string (≤ 200 chars), fleet/plan not an object,
 * todo/inflight/projects not an array of flat objects whose values are strings or finite numbers.
 */
export function parseOsSnapshot(raw: Buffer | string): ParsedOsSnapshot {
  const bytes = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.length;
  if (bytes > OS_SNAPSHOT_MAX_BYTES) return { ok: false, error: `snapshot is ${bytes} bytes; the limit is ${OS_SNAPSHOT_MAX_BYTES} (512 KB)` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    return { ok: false, error: 'snapshot is not valid JSON' };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: 'snapshot must be a JSON object' };
  for (const k of Object.keys(parsed)) {
    if (!(SNAPSHOT_FIELDS as readonly string[]).includes(k)) return { ok: false, error: `unknown field ${cap(k, 64)}` };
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
  return { ok: true, body: parsed as unknown as OsSnapshotBody, bytes };
}

/** Store a validated snapshot and prune history older than seven days (the new row always stays). */
export function storeOsSnapshot(db: Database.Database, body: OsSnapshotBody, bytes: number, nowIso: string): number {
  const cutoff = new Date(Date.parse(nowIso) - OS_HISTORY_DAYS * 86_400_000).toISOString();
  return db.transaction(() => {
    const id = Number(db.prepare(
      'INSERT INTO os_snapshot (host, received_at, at, boot_time, body, bytes) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(body.host, nowIso, body.at, body.boot_time, JSON.stringify(body), bytes).lastInsertRowid);
    db.prepare('DELETE FROM os_snapshot WHERE received_at < ? AND id <> ?').run(cutoff, id);
    return id;
  })();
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

export const OS_DIGEST_MAX_LINES = 12;
export const OS_DIGEST_STALE_MS = 24 * 3_600_000;
const OS_LINE_MAX = 240;

/**
 * The OS section of the Chief digest, from the latest snapshot: fleet drift entries that carry a
 * `your_move`, then the `todo` rows in bucket `today` (`do` and `due_label`), then one counts
 * line; at most 12 lines. No snapshot → null (the digest has no section). A snapshot received
 * more than 24 hours ago → one line saying since when.
 */
export function buildOsDigestSection(snap: Pick<OsSnapshotRow, 'received_at' | 'body'> | null, nowIso: string): string[] | null {
  if (!snap) return null;
  if (Date.parse(nowIso) - Date.parse(snap.received_at) > OS_DIGEST_STALE_MS) {
    return [`No report from the Mac mini since ${ctLabel(snap.received_at, nowIso)}; this section is out of date.`];
  }
  const { fleet, todo, inflight, projects } = snap.body;
  const drift = Array.isArray(fleet.drift) ? fleet.drift : [];
  const moves: string[] = [];
  for (const d of drift) {
    if (!isPlainObject(d) || typeof d.your_move !== 'string' || d.your_move.trim() === '') continue;
    const label = [d.label, d.kind].find((v) => typeof v === 'string' && v.trim() !== '') as string | undefined;
    moves.push(cap(`Fleet: ${label ? `${label}: ` : ''}${d.your_move.trim()}`, OS_LINE_MAX));
  }
  const today = todo.filter((r) => r.bucket === 'today');
  const week = todo.filter((r) => r.bucket === 'week').length;
  const todayLines = today.map((r) => {
    const due = typeof r.due_label === 'string' && r.due_label.trim() !== '' ? ` (${r.due_label.trim()})` : '';
    return cap(`Today: ${String(r.do ?? '').trim()}${due}`, OS_LINE_MAX);
  });
  const body = [...moves, ...todayLines];
  const shown = body.slice(0, OS_DIGEST_MAX_LINES - 1);
  const hidden = body.length - shown.length;
  const counts = `Mac mini at ${ctLabel(snap.received_at, nowIso)}: ${moves.length} fleet item${moves.length === 1 ? ' needs' : 's need'} Robert, `
    + `${today.length} to do today, ${week} this week, ${todo.length} on the list, ${inflight.length} in flight, ${projects.length} project${projects.length === 1 ? '' : 's'}`
    + `${hidden > 0 ? `; ${hidden} more line${hidden === 1 ? '' : 's'} not shown` : ''}.`;
  return [...shown, counts];
}
