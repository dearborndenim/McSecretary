// Applies trust-ledger lines through POST /spine/trust/promote (claude_code plan
// docs/superpowers/plans/2026-12-01-company-os-build-plan.md, package 2.2). Run through scripts/apply-authority.sh,
// which supplies the service's own variables with `railway run`; never run by hand with a token on the command line.
//   node --import tsx scripts/apply-authority.js <lines.json> [--set]
// <lines.json>: the `promote` array of claude_code's `node bin/authority-diff.js --json`, or that whole object.
// Without --set (or with LOCAL=1) it validates and prints, and changes nothing. With --set it posts each line with
// Authorization: Bearer $SPINE_ADMIN_TOKEN to OS_CONNECTOR_BASE_URL (else PUBLIC_BASE_URL). The token is never printed.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isPinned } from '../src/spine/gates.ts';

export const MAX_LINES = 60;
const AGENT_RE = /^[a-z][a-z0-9-]{0,63}$/;
const BRAND_RE = /^[a-z0-9][a-z0-9-]{0,63}$/; // BRAND_ID_RE in src/spine/api-routes.ts
const ACTION_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** One line -> null when it may be sent, else the reason. Wildcards (`*`) are refused: this script sets exact rows. */
export function validateLine(l) {
  if (!l || typeof l !== 'object' || Array.isArray(l)) return 'not an object';
  if (typeof l.agent !== 'string' || !AGENT_RE.test(l.agent)) return 'agent must be a lowercase slug';
  if (typeof l.brand_id !== 'string' || !BRAND_RE.test(l.brand_id)) return 'brand_id must be a lowercase slug';
  if (typeof l.action_type !== 'string' || !ACTION_RE.test(l.action_type)) return 'action_type must match ^[a-z][a-z0-9_]{0,63}$';
  if (!Number.isInteger(l.level) || l.level < 0 || l.level > 3) return 'level must be an integer 0 to 3';
  if (l.level > 1 && isPinned(l.action_type)) return `${l.action_type} is a pinned human gate and stays at level 1`;
  return null;
}

/** The parsed file -> its lines: an array, or an object with a `promote` array. */
export function linesOf(j) {
  if (Array.isArray(j)) return j;
  if (j && typeof j === 'object' && Array.isArray(j.promote)) return j.promote;
  throw new Error('expected an array of lines or an object with a promote array');
}

const id = (l) => `${l.agent} / ${l.brand_id} / ${l.action_type} -> level ${l.level}`;

async function main(argv) {
  const file = argv.find((a) => !a.startsWith('--'));
  const set = argv.includes('--set') && !process.env.LOCAL;
  if (!file || argv.some((a) => a.startsWith('--') && a !== '--set')) throw new Error('usage: apply-authority.sh <lines.json> [--set]');
  let lines;
  try { lines = linesOf(JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'))); } catch (e) { throw new Error(`${file}: ${e.message}`); }
  if (lines.length > MAX_LINES) throw new Error(`${lines.length} lines; at most ${MAX_LINES} a run (split the file)`);
  if (lines.length === 0) { console.log('no lines; nothing to do'); return 0; }
  const bad = lines.map((l, i) => [i, validateLine(l)]).filter(([, e]) => e);
  for (const [i, e] of bad) console.log(`INVALID line ${i + 1}: ${e}`);
  if (bad.length) throw new Error(`${bad.length} invalid line(s); nothing sent`);
  const clean = lines.map((l) => ({ agent: l.agent, brand_id: l.brand_id, action_type: l.action_type, level: l.level }));

  if (!set) {
    for (const l of clean) console.log(`would set ${id(l)}`);
    console.log('nothing changed: run with --set');
    return 0;
  }

  const token = process.env.SPINE_ADMIN_TOKEN;
  const base = process.env.OS_CONNECTOR_BASE_URL || process.env.PUBLIC_BASE_URL;
  if (!token) throw new Error('SPINE_ADMIN_TOKEN is not set in the service variables; nothing sent');
  if (!base) throw new Error('neither OS_CONNECTOR_BASE_URL nor PUBLIC_BASE_URL is set; nothing sent');
  const url = `${base.replace(/\/+$/, '')}/spine/trust/promote`;
  let failed = 0;
  for (const l of clean) {
    let status = 0;
    let text = '';
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(l),
        signal: AbortSignal.timeout(15000),
      });
      status = res.status;
      text = await res.text();
      if (res.ok) { console.log(`ok ${id(l)}`); continue; }
    } catch (e) { text = e instanceof Error ? e.message : String(e); }
    let msg = text;
    try { msg = JSON.parse(text).error ?? text; } catch { /* plain text */ }
    console.log(`FAIL ${id(l)}: HTTP ${status} ${String(msg).split(token).join('[token]').slice(0, 300)}`);
    failed += 1;
  }
  console.log(`${clean.length - failed} ok, ${failed} failed`);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(`apply-authority: ${e.message}`);
    process.exit(1);
  });
}
