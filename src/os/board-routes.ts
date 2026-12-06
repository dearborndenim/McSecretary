/**
 * The team's live board (claude_code spec docs/superpowers/specs/2026-12-06-board-scorecard.md,
 * package S3b). A private link with no login, so the team (and a TV on the floor) can see the
 * team scorecard the Mac mini sends with every OS snapshot.
 *
 *   GET|HEAD /board/<token>       → the page (src/os/board-page.html)
 *   GET      /board/<token>/data  → {scorecard, received_at, now} from the newest snapshot
 *
 * The token is the capability: the first 32 hex of HMAC-SHA256(SPINE_ADMIN_TOKEN,
 * "os-team-board/v1" + OS_BOARD_SALT). No new secret; change OS_BOARD_SALT to rotate it. Without
 * SPINE_ADMIN_TOKEN there is no token and every /board path is the same 404 as a wrong token.
 * Only the accepted `POST /spine/os/snapshot` answer reveals it (`board_path`); it is never logged.
 * No agent key, OAuth or cookie is read or set here.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type http from 'node:http';
import type Database from 'better-sqlite3';
import { getLatestOsSnapshot } from '../spine/os-store.js';

type Env = Record<string, string | undefined>;

const TOKEN_LABEL = 'os-team-board/v1';

/** The board token, or null when SPINE_ADMIN_TOKEN is unset. */
export function boardToken(env: Env = process.env): string | null {
  const key = env.SPINE_ADMIN_TOKEN;
  if (!key) return null;
  return crypto.createHmac('sha256', key).update(TOKEN_LABEL + (env.OS_BOARD_SALT ?? '')).digest('hex').slice(0, 32);
}

/** `/board/<token>` for the snapshot answer, or null when there is no token. */
export function boardPath(env: Env = process.env): string | null {
  const t = boardToken(env);
  return t === null ? null : `/board/${t}`;
}

function tokenMatches(expected: string | null, given: string): boolean {
  if (expected === null) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
} as const;

const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; "
  + "script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'";

export function boardPagePath(): string {
  const beside = fileURLToPath(new URL('./board-page.html', import.meta.url));
  if (fs.existsSync(beside)) return beside;
  return path.join(process.cwd(), 'src', 'os', 'board-page.html');
}

let cachedPage: string | null = null;
export function loadBoardPage(): string {
  if (cachedPage === null) cachedPage = fs.readFileSync(boardPagePath(), 'utf8');
  return cachedPage;
}

export interface BoardRouterDeps {
  db: Database.Database;
  env: Env;
  now: () => string;
  /** Injected in tests. */
  loadPage?: () => string;
}

const BOARD_RE = /^\/board\/([^/]+)(\/data)?$/;

export function createBoardRouter(deps: BoardRouterDeps) {
  const loadPage = deps.loadPage ?? loadBoardPage;

  const notFound = (req: http.IncomingMessage, res: http.ServerResponse): true => {
    req.resume();
    res.writeHead(404, { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return true;
  };

  return async function handleBoardRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const [pathname] = (req.url ?? '').split('?', 1) as [string];
    if (pathname !== '/board' && !pathname.startsWith('/board/')) return false;

    const m = BOARD_RE.exec(pathname);
    if (!m || !tokenMatches(boardToken(deps.env), m[1]!)) return notFound(req, res);
    const isData = m[2] !== undefined;

    try {
      if (!isData && (req.method === 'GET' || req.method === 'HEAD')) {
        const html = loadPage();
        res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': PAGE_CSP });
        res.end(req.method === 'HEAD' ? undefined : html);
        return true;
      }
      if (isData && req.method === 'GET') {
        const snap = getLatestOsSnapshot(deps.db);
        const body = {
          scorecard: snap?.body.scorecard ?? null,
          received_at: snap?.received_at ?? null,
          now: deps.now(),
        };
        res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
        return true;
      }
      return notFound(req, res);
    } catch (err) {
      console.error('board route error', err instanceof Error ? err.message : 'unknown');
      res.writeHead(500, { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal error');
      return true;
    }
  };
}
