import type Database from 'better-sqlite3';

/**
 * Company OS connector sign-in (claude_code spec
 * docs/superpowers/specs/2026-12-02-company-os-connector.md § 4, package A).
 *
 * One row per code, access token or refresh token. Only the SHA-256 of a
 * token is stored; the token itself is shown once, in the answer that issues
 * it. A family is everything issued from one sign-in: revoking a family sets
 * revoked_at on all of its rows.
 *
 * Columns the spec names: id, family_id, kind, token_hash, code_challenge,
 * resource, created_at, expires_at, used_at, revoked_at, ip. Added because the
 * spec's own rules need them:
 * - client_id, redirect_uri: a code is bound to them (§ 4.5 / 4.6).
 * - secret_tag: an HMAC (keyed by SPINE_ADMIN_TOKEN) of the password digest the
 *   family signed in with, never the password digest itself; a family whose
 *   tag no longer matches is dead (§ 4 "changing STAFF_UI_PASSWORD ends every family").
 * - family_expires_at: sign-in + 90 days, copied to every row of the family.
 * - last_used_at: set when an access token passes the bearer check or a refresh
 *   token is rotated (the "last used" of the staff page's connector box).
 */
export function initializeOsOAuthSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS os_oauth_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      family_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('code', 'access', 'refresh')),
      token_hash TEXT NOT NULL UNIQUE,
      client_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL DEFAULT '',
      code_challenge TEXT NOT NULL DEFAULT '',
      resource TEXT NOT NULL,
      secret_tag TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      family_expires_at TEXT NOT NULL,
      used_at TEXT,
      revoked_at TEXT,
      last_used_at TEXT,
      ip TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_os_oauth_tokens_family ON os_oauth_tokens (family_id);
    CREATE INDEX IF NOT EXISTS idx_os_oauth_tokens_expires ON os_oauth_tokens (expires_at);
  `);
}
