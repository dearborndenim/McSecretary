import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { initializeSchema } from '../../src/db/schema.js';
import { storeOsSnapshot, type OsSnapshotBody } from '../../src/spine/os-store.js';
import { boardToken, createBoardRouter, loadBoardPage } from '../../src/os/board-routes.js';

const NOW = '2026-12-06T15:00:00.000Z';
const ENV = { SPINE_ADMIN_TOKEN: 't'.repeat(40) };

function fakeReq(method: string, url: string): import('node:http').IncomingMessage {
  return { method, url, headers: {}, resume() { return this; } } as unknown as import('node:http').IncomingMessage;
}

function fakeRes() {
  const out = { status: 0, body: undefined as string | undefined, headers: {} as Record<string, string> };
  const res = {
    writeHead(s: number, h?: Record<string, string>) { out.status = s; Object.assign(out.headers, h ?? {}); return res; },
    end(b?: string) { out.body = b; },
  };
  return { res: res as unknown as import('node:http').ServerResponse, out };
}

const snap = (scorecard?: Record<string, unknown>): OsSnapshotBody => ({
  host: 'mac-mini', at: NOW, boot_time: NOW, fleet: {}, todo: [], inflight: [], projects: [], plan: {},
  ...(scorecard ? { scorecard } : {}),
});

const BASE = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

describe('boardToken', () => {
  it('is 32 hex, stable, changes with OS_BOARD_SALT, and is absent without the secret', () => {
    const t = boardToken(ENV)!;
    expect(t).toMatch(/^[a-f0-9]{32}$/);
    expect(boardToken({ ...ENV })).toBe(t);
    expect(boardToken({ ...ENV, OS_BOARD_SALT: '2' })).not.toBe(t);
    expect(boardToken({ ...ENV, SPINE_ADMIN_TOKEN: 'u'.repeat(40) })).not.toBe(t);
    expect(boardToken({})).toBeNull();
    expect(boardToken({ OS_BOARD_SALT: '2' })).toBeNull();
  });
});

describe('the /board routes', () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(':memory:'); initializeSchema(db); });
  afterEach(() => db.close());

  const call = async (method: string, url: string, env: Record<string, string | undefined> = ENV) => {
    const r = fakeRes();
    const handled = await createBoardRouter({ db, env, now: () => NOW, loadPage: () => '<html>board</html>' })(fakeReq(method, url), r.res);
    return { handled, ...r.out };
  };
  const token = boardToken(ENV)!;

  it('serves the page (GET and HEAD) and the data with the right token, with every header', async () => {
    const page = await call('GET', `/board/${token}`);
    expect(page).toMatchObject({ handled: true, status: 200, body: '<html>board</html>' });
    expect(page.headers).toMatchObject({ ...BASE, 'Content-Type': 'text/html; charset=utf-8' });
    expect(page.headers['Content-Security-Policy']).toBe("default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'");
    expect(page.headers['Set-Cookie']).toBeUndefined();
    const head = await call('HEAD', `/board/${token}`);
    expect(head).toMatchObject({ status: 200, body: undefined });
    const data = await call('GET', `/board/${token}/data`);
    expect(data.status).toBe(200);
    expect(data.headers).toMatchObject({ ...BASE, 'Content-Type': 'application/json' });
    expect(JSON.parse(data.body!)).toEqual({ scorecard: null, received_at: null, now: NOW });
  });

  it('the data is the newest snapshot\'s scorecard, null when that snapshot has none', async () => {
    const card = { format: 'scorecard/1', team: true, rows: [{ id: 'pairs', value: 412 }] };
    storeOsSnapshot(db, snap({ ...card, rows: [] }), 10, '2026-12-06T14:50:00.000Z', 'os-snapshot');
    storeOsSnapshot(db, snap(card), 10, '2026-12-06T14:55:00.000Z', 'os-snapshot');
    expect(JSON.parse((await call('GET', `/board/${token}/data`)).body!))
      .toEqual({ scorecard: card, received_at: '2026-12-06T14:55:00.000Z', now: NOW });
    storeOsSnapshot(db, snap(), 10, '2026-12-06T14:59:00.000Z', 'os-snapshot');
    expect(JSON.parse((await call('GET', `/board/${token}/data`)).body!))
      .toEqual({ scorecard: null, received_at: '2026-12-06T14:59:00.000Z', now: NOW });
  });

  it('answers the same 404 for a wrong or missing token, another method or path, and with no secret', async () => {
    const misses: Array<[string, string, Record<string, string | undefined>?]> = [
      ['GET', `/board/${'0'.repeat(32)}`],
      ['GET', `/board/${token.slice(0, 31)}`],
      ['GET', `/board/${token}x`],
      ['GET', `/board/${'0'.repeat(32)}/data`],
      ['GET', '/board'],
      ['GET', '/board/'],
      ['GET', `/board/${token}/`],
      ['GET', `/board/${token}/other`],
      ['HEAD', `/board/${token}/data`],
      ['POST', `/board/${token}`],
      ['POST', `/board/${token}/data`],
      ['DELETE', `/board/${token}`],
      ['GET', `/board/${token}`, {}],
      ['GET', `/board/${token}/data`, {}],
      ['GET', `/board/${token}`, { ...ENV, OS_BOARD_SALT: 'rotated' }],
    ];
    for (const [method, url, env] of misses) {
      const r = await call(method, url, env ?? ENV);
      expect({ url, method, handled: r.handled, status: r.status, body: r.body, headers: r.headers })
        .toEqual({ url, method, handled: true, status: 404, body: 'Not found', headers: { ...BASE, 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  });

  it('is not reachable under /spine or /mcp, and leaves other paths alone', async () => {
    for (const url of [`/spine/board/${token}`, `/os/mcp/board/${token}`, `/mcp/board/${token}`, '/boardroom', '/lions']) {
      expect((await call('GET', url)).handled).toBe(false);
    }
  });

  it('the shipped page fetches data beside its own address', () => {
    expect(loadBoardPage()).toContain("location.pathname.replace(/\\/$/, '') + '/data'");
  });
});
