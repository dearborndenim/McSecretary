import type Database from 'better-sqlite3';

/**
 * Company OS store (claude_code plan docs/superpowers/plans/2026-12-01-company-os-build-plan.md,
 * package 0.3, "Shapes settled first" § 4). The Mac mini posts one snapshot every five minutes
 * (`os_snapshot`: the latest plus seven days of history); presses on the dashboard queue in
 * `os_commands` for the Mac mini to drain (stored as data, never run); `os_watch_state` is the
 * one-row state of the "Mac mini silent" watch (src/spine/jobs.ts runOsWatch).
 */
export function initializeOsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS os_snapshot (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      host TEXT NOT NULL,
      -- McSecretary's clock: the watch and the digest age a snapshot by this, never by the Mac's own 'at'.
      received_at TEXT NOT NULL,
      at TEXT NOT NULL,
      boot_time TEXT NOT NULL,
      body TEXT NOT NULL,
      bytes INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_os_snapshot_received ON os_snapshot(received_at);

    CREATE TABLE IF NOT EXISTS os_commands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      verb TEXT NOT NULL CHECK (verb IN ('tick', 'fact')),
      ref TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      acked_at TEXT,
      result TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_os_commands_unacked ON os_commands(acked_at, id);

    -- Which connector sign-in queued a command (src/os/tools.ts), for its hourly and daily caps.
    -- Kept apart from os_commands so the Mac mini's GET /spine/os/commands rows do not change.
    CREATE TABLE IF NOT EXISTS os_command_callers (
      command_id INTEGER PRIMARY KEY REFERENCES os_commands(id),
      caller TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_os_command_callers ON os_command_callers(caller, created_at);

    -- One row (id = 1). silent_notice_at set = a "silent" notice is open; it is cleared when
    -- the "back" notice is posted. silent_last_received_at / silent_boot_time are the latest
    -- snapshot's received_at and boot_time when the silence was reported.
    CREATE TABLE IF NOT EXISTS os_watch_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      silent_notice_at TEXT,
      silent_last_received_at TEXT,
      silent_boot_time TEXT,
      silent_event_id INTEGER,
      back_event_id INTEGER,
      updated_at TEXT NOT NULL
    );
  `);
}
