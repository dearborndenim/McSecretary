/**
 * Admin CLI for managing McSecretary users.
 * Usage: npx tsx src/admin.ts <command> [options]
 *
 * Commands:
 *   add-user        --name <name> --email <email> --role <admin|member> [--timezone <tz>] [--briefing-cron <cron>]
 *   add-email       --user-id <id> --email <email> [--provider <provider>]
 *   set-preferences --user-id <id> [--business-context <text>] [--briefing-cron <cron>]
 *   list-users
 *   generate-invite --user-id <id>
 *   promote         --agent <agent> --action <action_type> --level <0-3> [--brand dearborn-denim]
 *   set-grants      --email <email> --groups <group,group>
 *   set-location    --email <email> --location <gid|store|factory|none>
 *   set-language    --email <email> --language <bcp47|none>
 *   os-connector-revoke   sign Claude out of the Company OS connector (every sign-in)
 */

import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import {
  createUserWithInvite,
  getAllUsers,
  addEmailAccount,
  setUserPreferences,
  getUserEmailAccounts,
  createInvite,
} from './db/user-queries.js';
import { promoteTrust, getTrustRow } from './db/trust-queries.js';
import type { TrustLevel } from './spine/types.js';
import { grantGroups, setLocationByEmail, setLanguageByEmail } from './staff/admin-commands.js';
// Not config.ts: the CLI must run without the Azure/Telegram env vars config.ts requires.
import { brandsDirFromEnv } from './spine/brand-config.js';
import { listOsConnectorSignIns, revokeOsConnectorSignIns } from './os/oauth-routes.js';
import { recordAdminAudit } from './db/staff-ui-queries.js';

const DEFAULT_BRAND_ID = 'dearborn-denim';

function pinnedRefusalMessage(actionType: string, reason: 'pinned' | 'out_of_range'): string {
  return reason === 'pinned'
    ? `${actionType} is a pinned human gate and stays at level 1.`
    : 'Level must be 0–3.';
}

export interface AdminCommand {
  action: string;
  args: Record<string, string>;
}

export function parseAdminCommand(argv: string[]): AdminCommand {
  const action = argv[0]!;
  const args: Record<string, string> = {};
  for (let i = 1; i < argv.length; i += 2) {
    const key = argv[i]!.replace(/^--/, '');
    args[key] = argv[i + 1] ?? '';
  }
  return { action, args };
}

export async function executeAdminCommand(db: Database.Database, cmd: AdminCommand): Promise<string> {
  switch (cmd.action) {
    case 'add-user': {
      const { id, code } = createUserWithInvite(db, {
        name: cmd.args.name!,
        email: cmd.args.email!,
        role: (cmd.args.role as 'admin' | 'member') ?? 'member',
        timezone: cmd.args.timezone,
        briefing_cron: cmd.args['briefing-cron'],
      });
      return `Created user: ${cmd.args.name} (${id})\nInvite code: ${code}\nTell them to message the bot with: /start ${code}`;
    }

    case 'add-email': {
      const emailId = crypto.randomUUID();
      addEmailAccount(db, {
        id: emailId,
        user_id: cmd.args['user-id']!,
        email_address: cmd.args.email!,
        provider: cmd.args.provider ?? 'outlook',
      });
      return `Email account added: ${cmd.args.email}`;
    }

    case 'set-preferences': {
      const prefs: Record<string, string> = {};
      if (cmd.args['business-context']) prefs.business_context = cmd.args['business-context'];
      if (cmd.args['briefing-cron']) {
        db.prepare('UPDATE users SET briefing_cron = ? WHERE id = ?').run(
          cmd.args['briefing-cron'],
          cmd.args['user-id'],
        );
      }
      if (Object.keys(prefs).length > 0) {
        setUserPreferences(db, cmd.args['user-id']!, prefs);
      }
      return `Preferences updated for ${cmd.args['user-id']}`;
    }

    case 'list-users': {
      const users = getAllUsers(db);
      if (users.length === 0) return 'No users.';
      const lines = users.map((u) => {
        const accounts = getUserEmailAccounts(db, u.id);
        const emails = accounts.map((a) => a.email_address).join(', ');
        return `${u.name} (${u.role}) — ${u.email} | Telegram: ${u.telegram_chat_id ?? 'not linked'} | Accounts: ${emails || 'none'}`;
      });
      return lines.join('\n');
    }

    case 'generate-invite': {
      const code = createInvite(db, cmd.args['user-id']!);
      return `Invite code: ${code}\nExpires in 24 hours.`;
    }

    case 'promote': {
      if (!cmd.args.agent || !cmd.args.action || cmd.args.level === undefined) {
        return 'Usage: promote --agent <agent> --action <action_type> --level <0-3> [--brand dearborn-denim]';
      }
      const level = Number(cmd.args.level) as TrustLevel;
      const key = { agent: cmd.args.agent, brand_id: cmd.args.brand || DEFAULT_BRAND_ID, action_type: cmd.args.action };
      const r = promoteTrust(db, key, level, 'admin-cli', new Date().toISOString());
      if (!r.ok) return pinnedRefusalMessage(key.action_type, r.reason);
      return JSON.stringify(getTrustRow(db, key), null, 2);
    }

    case 'set-grants': {
      if (!cmd.args.email || !cmd.args.groups) return 'Usage: set-grants --email <email> --groups <group,group>';
      const groups = cmd.args.groups.split(',').map((g) => g.trim().toLowerCase()).filter(Boolean);
      return grantGroups(db, cmd.args.email, groups).message;
    }

    case 'set-location': {
      if (!cmd.args.email || !cmd.args.location) return 'Usage: set-location --email <email> --location <gid|store|factory|none>';
      return setLocationByEmail(db, cmd.args.email, cmd.args.location, brandsDirFromEnv()).message;
    }

    case 'set-language': {
      if (!cmd.args.email || !cmd.args.language) return 'Usage: set-language --email <email> --language <bcp47|none>';
      return setLanguageByEmail(db, cmd.args.email, cmd.args.language).message;
    }

    case 'os-connector-revoke': {
      // The CLI twin of "Sign Claude out" on /staff: every connector sign-in ends; one admin_audit row.
      const nowIso = new Date().toISOString();
      const live = db.transaction(() => {
        const n = listOsConnectorSignIns(db, process.env, nowIso).length;
        const r = revokeOsConnectorSignIns(db, nowIso);
        recordAdminAudit(db, { actor: 'admin-cli', action: 'os_connector_revoke', target: null, detail: { live_sign_ins: n, families: r.families } }, nowIso);
        return n;
      })();
      return `Claude is signed out of Company OS (${live} live sign-in${live === 1 ? '' : 's'} ended).`;
    }

    default:
      return `Unknown command: ${cmd.action}. Available: add-user, add-email, set-preferences, list-users, generate-invite, promote, set-grants, set-location, set-language, os-connector-revoke`;
  }
}

// CLI entry point — only runs when executed directly
const isMainModule = process.argv[1]?.endsWith('admin.ts') || process.argv[1]?.endsWith('admin.js');
if (isMainModule) {
  (async () => {
    const { default: DatabaseConstructor } = await import('better-sqlite3');
    const { initializeSchema } = await import('./db/schema.js');

    // Admin CLI uses DB_PATH directly — doesn't need Azure/Telegram env vars
    const dbPath = process.env.DB_PATH || '/data/secretary.db';
    const db = new DatabaseConstructor(dbPath);
    db.pragma('journal_mode = WAL');
    initializeSchema(db);

    const cmd = parseAdminCommand(process.argv.slice(2));
    try {
      const result = await executeAdminCommand(db, cmd);
      console.log(result);
    } catch (err) {
      console.error('Admin command failed:', err);
      process.exit(1);
    } finally {
      db.close();
    }
  })();
}
