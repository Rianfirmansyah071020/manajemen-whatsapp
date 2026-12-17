'use strict';

const crypto = require('crypto');

function tableHasColumn(db, tableName, colName) {
  return db
    .prepare(`PRAGMA table_info(${tableName})`)
    .all()
    .some((c) => c.name === colName);
}

function addColumnIfMissing(db, tableName, colName, colDef) {
  if (!tableHasColumn(db, tableName, colName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef}`);
  }
}

const MIGRATIONS = [
  {
    version: '001',
    name: 'expand_rbac_and_session_drivers',
    disableForeignKeys: true,
    up(db) {
      const usRow = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user_sessions'")
        .get();
      if (usRow?.sql && (!usRow.sql.includes("'agent'") || !usRow.sql.includes("'viewer'"))) {
        db.exec(`
          CREATE TABLE user_sessions_v2 (
            user_id INTEGER NOT NULL,
            session_id TEXT NOT NULL,
            permission TEXT NOT NULL DEFAULT 'operator' CHECK (permission IN ('owner', 'operator', 'agent', 'viewer')),
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            PRIMARY KEY (user_id, session_id),
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
          );
          INSERT INTO user_sessions_v2 (user_id, session_id, permission, created_at)
          SELECT user_id, session_id, permission, created_at FROM user_sessions;
          DROP TABLE user_sessions;
          ALTER TABLE user_sessions_v2 RENAME TO user_sessions;
          CREATE INDEX IF NOT EXISTS idx_user_sessions_session ON user_sessions(session_id);
        `);
      }

      addColumnIfMissing(db, 'sessions', 'driver_type', "TEXT NOT NULL DEFAULT 'wwebjs'");
      addColumnIfMissing(db, 'sessions', 'driver_config_enc', 'TEXT');
      addColumnIfMissing(db, 'sessions', 'idle_hibernate_minutes', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'sessions', 'last_activity_at', 'TEXT');
    },
  },
  {
    version: '002',
    name: 'materialized_conversations_and_sla',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversations (
          session_id TEXT NOT NULL,
          peer_key TEXT NOT NULL,
          is_group INTEGER NOT NULL DEFAULT 0,
          last_log_id INTEGER NOT NULL DEFAULT 0,
          last_inbound_id INTEGER NOT NULL DEFAULT 0,
          last_inbound_at TEXT,
          last_message TEXT,
          last_direction TEXT,
          last_status TEXT,
          last_at TEXT,
          message_count INTEGER NOT NULL DEFAULT 0,
          first_unanswered_in_at TEXT,
          human_handled_until TEXT,
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (session_id, peer_key),
          FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_conversations_session_order ON conversations(session_id, last_log_id DESC);
        CREATE INDEX IF NOT EXISTS idx_conversations_sla ON conversations(session_id, first_unanswered_in_at);
        CREATE INDEX IF NOT EXISTS idx_conversations_inbound ON conversations(session_id, last_inbound_id DESC);
      `);

      db.exec(`
        WITH conv_stats AS (
          SELECT
            session_id,
            peer_key,
            COUNT(*) AS msg_count,
            MAX(id) AS last_log_id,
            COALESCE(MAX(CASE WHEN direction = 'inbound' THEN id ELSE 0 END), 0) AS last_inbound_id,
            MAX(CASE WHEN direction = 'inbound' THEN created_at ELSE NULL END) AS last_inbound_at,
            COALESCE(MAX(CASE
              WHEN direction = 'outbound'
               AND status != 'failed'
               AND COALESCE(triggered_by, '') NOT LIKE 'auto_reply%'
               AND COALESCE(triggered_by, '') NOT LIKE 'autoreply:%'
               AND COALESCE(triggered_by, '') NOT LIKE 'flow:%'
              THEN id ELSE 0 END), 0) AS last_human_out_id
          FROM message_logs
          WHERE peer_key IS NOT NULL AND peer_key != ''
          GROUP BY session_id, peer_key
        )
        INSERT OR REPLACE INTO conversations (
          session_id, peer_key, is_group, last_log_id, last_inbound_id, last_inbound_at,
          last_message, last_direction, last_status, last_at, message_count, first_unanswered_in_at, updated_at
        )
        SELECT
          cs.session_id,
          cs.peer_key,
          CASE WHEN cs.peer_key LIKE '%@g.us' THEN 1 ELSE 0 END AS is_group,
          cs.last_log_id,
          cs.last_inbound_id,
          cs.last_inbound_at,
          COALESCE(lm.content, '') AS last_message,
          lm.direction AS last_direction,
          lm.status AS last_status,
          lm.created_at AS last_at,
          cs.msg_count,
          CASE
            WHEN cs.last_inbound_id > cs.last_human_out_id THEN (
              SELECT MIN(um.created_at)
              FROM message_logs um
              WHERE um.session_id = cs.session_id
                AND um.peer_key = cs.peer_key
                AND um.direction = 'inbound'
                AND um.id > cs.last_human_out_id
            )
            ELSE NULL
          END AS first_unanswered_in_at,
          datetime('now')
        FROM conv_stats cs
        JOIN message_logs lm ON lm.id = cs.last_log_id;
      `);
    },
  },
  {
    version: '003',
    name: 'durable_webhooks_and_endpoints',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS webhook_endpoints (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          name TEXT NOT NULL DEFAULT 'Endpoint Tambahan',
          url TEXT NOT NULL,
          secret_enc TEXT,
          events_json TEXT,
          is_active INTEGER NOT NULL DEFAULT 1,
          max_retries INTEGER NOT NULL DEFAULT 3,
          timeout_ms INTEGER NOT NULL DEFAULT 5000,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_session ON webhook_endpoints(session_id, is_active);
      `);

      addColumnIfMissing(db, 'webhook_logs', 'endpoint_id', 'INTEGER');
      addColumnIfMissing(db, 'webhook_logs', 'delivery_id', 'TEXT');
      addColumnIfMissing(db, 'webhook_logs', 'next_retry_at', 'TEXT');
      addColumnIfMissing(db, 'webhook_logs', 'max_attempts', 'INTEGER NOT NULL DEFAULT 3');
      addColumnIfMissing(db, 'webhook_logs', 'status', "TEXT NOT NULL DEFAULT 'delivered'");
      addColumnIfMissing(db, 'webhook_logs', 'payload_gzip_b64', 'TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_webhook_logs_retry ON webhook_logs(status, next_retry_at)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_webhook_logs_delivery ON webhook_logs(delivery_id)');
    },
  },
  {
    version: '004',
    name: 'chatbot_flows_synonyms_and_campaigns',
    disableForeignKeys: true,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS chatbot_flows (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          name TEXT NOT NULL,
          trigger_type TEXT NOT NULL DEFAULT 'keyword' CHECK (trigger_type IN ('keyword', 'regex', 'fallback')),
          trigger_keyword TEXT NOT NULL DEFAULT '',
          steps_json TEXT NOT NULL DEFAULT '[]',
          timeout_minutes INTEGER NOT NULL DEFAULT 30,
          priority INTEGER NOT NULL DEFAULT 100,
          is_active INTEGER NOT NULL DEFAULT 1,
          hit_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_chatbot_flows_session ON chatbot_flows(session_id, is_active, priority);

        CREATE TABLE IF NOT EXISTS chatbot_states (
          session_id TEXT NOT NULL,
          peer_key TEXT NOT NULL,
          flow_id INTEGER NOT NULL,
          current_step_id TEXT NOT NULL,
          context_json TEXT NOT NULL DEFAULT '{}',
          expires_at TEXT NOT NULL,
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (session_id, peer_key),
          FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE,
          FOREIGN KEY (flow_id) REFERENCES chatbot_flows(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_chatbot_states_exp ON chatbot_states(expires_at);

        CREATE TABLE IF NOT EXISTS smart_synonyms (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT,
          canonical_key TEXT NOT NULL,
          synonyms_json TEXT NOT NULL DEFAULT '[]',
          is_active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_smart_synonyms_scope ON smart_synonyms(session_id, is_active);
      `);

      addColumnIfMissing(db, 'scheduled_campaigns', 'cron_expression', 'TEXT');
      addColumnIfMissing(db, 'scheduled_campaigns', 'delivered_count', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'scheduled_campaigns', 'read_count', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'scheduled_campaigns', 'delivery_state', "TEXT NOT NULL DEFAULT 'pending'");
      addColumnIfMissing(db, 'scheduled_campaign_runs', 'updated_at', 'TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_campaign_runs_log_id ON scheduled_campaign_runs(log_id)');

      const campRow = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_campaigns'")
        .get();
      if (campRow?.sql && !campRow.sql.includes("'cron'")) {
        db.exec(`
          CREATE TABLE scheduled_campaigns_v2 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            title TEXT NOT NULL,
            template_id INTEGER,
            message_body TEXT NOT NULL,
            variants_json TEXT NOT NULL DEFAULT '[]',
            media_url TEXT,
            media_base64 TEXT,
            mimetype TEXT,
            filename TEXT,
            media_items_json TEXT DEFAULT '[]',
            send_options_json TEXT DEFAULT '{}',
            target_mode TEXT NOT NULL DEFAULT 'csv' CHECK (target_mode IN ('tag', 'contacts', 'csv')),
            tag_id INTEGER,
            static_targets_json TEXT NOT NULL DEFAULT '[]',
            recurrence TEXT NOT NULL DEFAULT 'once' CHECK (recurrence IN ('once', 'daily', 'weekly', 'monthly', 'cron')),
            cron_expression TEXT,
            scheduled_at TEXT NOT NULL,
            next_run_at TEXT,
            recurrence_anchor_at TEXT,
            active_batch_id TEXT,
            last_run_at TEXT,
            first_due_at TEXT,
            quiet_hours_respect INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'paused', 'cancelled', 'failed')),
            delivery_state TEXT NOT NULL DEFAULT 'pending',
            total_targets INTEGER NOT NULL DEFAULT 0,
            dispatched_count INTEGER NOT NULL DEFAULT 0,
            delivered_count INTEGER NOT NULL DEFAULT 0,
            read_count INTEGER NOT NULL DEFAULT 0,
            failed_count INTEGER NOT NULL DEFAULT 0,
            error_message TEXT,
            created_by TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE,
            FOREIGN KEY (template_id) REFERENCES message_templates(id) ON DELETE SET NULL,
            FOREIGN KEY (tag_id) REFERENCES session_contact_tags(id) ON DELETE SET NULL
          );
          INSERT INTO scheduled_campaigns_v2 (
            id, session_id, title, template_id, message_body, variants_json,
            media_url, media_base64, mimetype, filename, media_items_json, send_options_json,
            target_mode, tag_id, static_targets_json, recurrence, cron_expression,
            scheduled_at, next_run_at, recurrence_anchor_at, active_batch_id, last_run_at, first_due_at,
            quiet_hours_respect, status, delivery_state, total_targets, dispatched_count, delivered_count, read_count, failed_count,
            error_message, created_by, created_at, updated_at
          )
          SELECT
            id, session_id, title, template_id, message_body, variants_json,
            media_url, media_base64, mimetype, filename, COALESCE(media_items_json, '[]'), COALESCE(send_options_json, '{}'),
            target_mode, tag_id, static_targets_json, recurrence, cron_expression,
            scheduled_at, next_run_at, recurrence_anchor_at, active_batch_id, last_run_at, first_due_at,
            quiet_hours_respect, status, COALESCE(delivery_state, 'pending'), total_targets, dispatched_count, COALESCE(delivered_count, 0), COALESCE(read_count, 0), failed_count,
            error_message, created_by, created_at, updated_at
          FROM scheduled_campaigns;
          DROP TABLE scheduled_campaigns;
          ALTER TABLE scheduled_campaigns_v2 RENAME TO scheduled_campaigns;
          CREATE INDEX IF NOT EXISTS idx_campaigns_due ON scheduled_campaigns(status, next_run_at);
        `);
      }
    },
  },
  {
    version: '005',
    name: 'backup_history_and_inbox_handoff_settings',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS backup_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          filename TEXT NOT NULL,
          file_path TEXT NOT NULL,
          size_bytes INTEGER NOT NULL DEFAULT 0,
          encrypted INTEGER NOT NULL DEFAULT 0,
          trigger_type TEXT NOT NULL DEFAULT 'manual',
          status TEXT NOT NULL DEFAULT 'completed',
          error_message TEXT,
          created_by TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_backup_history_created ON backup_history(id DESC);
      `);
      addColumnIfMissing(db, 'inbox_conversations_meta', 'human_handled_until', 'TEXT');
    },
  },
  {
    version: '006',
    name: 'restore_campaigns_session_due_index',
    up(db) {
      db.exec('CREATE INDEX IF NOT EXISTS idx_campaigns_session_due ON scheduled_campaigns(session_id, status, id DESC)');
    },
  },
  {
    version: '007',
    name: 'api_send_logs_and_message_source',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS api_send_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          request_id TEXT,
          endpoint TEXT NOT NULL,
          method TEXT NOT NULL DEFAULT 'POST',
          session_id TEXT,
          key_type TEXT NOT NULL DEFAULT 'unknown',
          api_key_id INTEGER,
          api_key_name TEXT,
          key_prefix TEXT,
          key_fingerprint TEXT,
          auth_channel TEXT NOT NULL DEFAULT 'none',
          actor TEXT,
          ip_address TEXT,
          user_agent TEXT,
          target_number TEXT,
          recipient_count INTEGER NOT NULL DEFAULT 0,
          message_type TEXT,
          content_preview TEXT,
          http_status INTEGER NOT NULL,
          outcome TEXT NOT NULL DEFAULT 'accepted',
          error_message TEXT,
          log_id INTEGER,
          job_id TEXT,
          log_ids_json TEXT,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_api_send_logs_created ON api_send_logs(id DESC);
        CREATE INDEX IF NOT EXISTS idx_api_send_logs_session_id ON api_send_logs(session_id, id DESC);
        CREATE INDEX IF NOT EXISTS idx_api_send_logs_created_at ON api_send_logs(created_at);
        CREATE INDEX IF NOT EXISTS idx_api_send_logs_outcome ON api_send_logs(outcome, id DESC);
        CREATE INDEX IF NOT EXISTS idx_api_send_logs_key_fp ON api_send_logs(key_fingerprint, id DESC);
        CREATE INDEX IF NOT EXISTS idx_api_send_logs_log_id ON api_send_logs(log_id);
      `);
      addColumnIfMissing(db, 'message_logs', 'source_channel', 'TEXT');
      addColumnIfMissing(db, 'message_logs', 'api_key_prefix', 'TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_logs_source_channel ON message_logs(source_channel, id DESC)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_logs_triggered_by ON message_logs(triggered_by, id DESC)');
    },
  },
  {
    version: '008',
    name: 'purge_private_chat_history',
    up(db) {
      // Remove personal incoming chats, WA history_sync pulls, and phone_sync records permanently.
      db.exec(`
        DELETE FROM message_logs
        WHERE direction != 'outbound'
           OR LOWER(COALESCE(triggered_by, '')) IN ('history_sync', 'phone_sync')
           OR LOWER(COALESCE(source_channel, '')) IN ('history_sync', 'phone_sync');

        UPDATE message_logs
        SET source_channel = CASE
          WHEN LOWER(COALESCE(triggered_by, '')) = 'master' OR LOWER(COALESCE(triggered_by, '')) LIKE 'apikey:%' THEN 'api'
          WHEN LOWER(COALESCE(triggered_by, '')) LIKE 'user:%' OR LOWER(COALESCE(triggered_by, '')) LIKE '%:retry%' THEN 'dashboard'
          WHEN LOWER(COALESCE(triggered_by, '')) LIKE 'schedule:%'
            OR LOWER(COALESCE(triggered_by, '')) LIKE 'campaign:%'
            OR LOWER(COALESCE(triggered_by, '')) LIKE 'autoreply:%'
            OR LOWER(COALESCE(triggered_by, '')) LIKE 'flow:%'
            OR LOWER(COALESCE(triggered_by, '')) IN ('auto_reply', 'auto_optout', 'auto_resubscribe', 'call_auto_reply', 'ai_fallback', 'forward')
          THEN 'automation'
          ELSE 'dashboard'
        END
        WHERE COALESCE(TRIM(source_channel), '') = '';

        DELETE FROM poll_votes
        WHERE NOT EXISTS (
          SELECT 1 FROM message_logs m
          WHERE m.session_id = poll_votes.session_id
            AND m.wa_message_id = poll_votes.parent_wa_message_id
        );

        DELETE FROM conversations
        WHERE NOT EXISTS (
          SELECT 1 FROM message_logs m
          WHERE m.session_id = conversations.session_id
            AND COALESCE(NULLIF(m.peer_key, ''), m.target_number) = conversations.peer_key
        );

        DELETE FROM inbox_read_state
        WHERE NOT EXISTS (
          SELECT 1 FROM conversations c
          WHERE c.session_id = inbox_read_state.session_id
            AND c.peer_key = inbox_read_state.peer_key
        );

        DELETE FROM inbox_conversations_meta
        WHERE NOT EXISTS (
          SELECT 1 FROM conversations c
          WHERE c.session_id = inbox_conversations_meta.session_id
            AND c.peer_key = inbox_conversations_meta.peer_key
        );

        DELETE FROM inbox_internal_notes
        WHERE NOT EXISTS (
          SELECT 1 FROM conversations c
          WHERE c.session_id = inbox_internal_notes.session_id
            AND c.peer_key = inbox_internal_notes.peer_key
        );

        WITH agg AS (
          SELECT
            session_id,
            COALESCE(NULLIF(peer_key, ''), target_number) AS norm_peer,
            MAX(id) AS last_id,
            COUNT(*) AS msg_cnt
          FROM message_logs
          GROUP BY session_id, norm_peer
        )
        UPDATE conversations
        SET
          last_log_id = (
            SELECT a.last_id FROM agg a
            WHERE a.session_id = conversations.session_id AND a.norm_peer = conversations.peer_key
          ),
          last_inbound_id = 0,
          last_inbound_at = NULL,
          last_message = COALESCE((
            SELECT m.content FROM message_logs m
            JOIN agg a ON a.last_id = m.id
            WHERE a.session_id = conversations.session_id AND a.norm_peer = conversations.peer_key
          ), ''),
          last_direction = 'outbound',
          last_status = COALESCE((
            SELECT m.status FROM message_logs m
            JOIN agg a ON a.last_id = m.id
            WHERE a.session_id = conversations.session_id AND a.norm_peer = conversations.peer_key
          ), 'sent'),
          last_at = COALESCE((
            SELECT m.created_at FROM message_logs m
            JOIN agg a ON a.last_id = m.id
            WHERE a.session_id = conversations.session_id AND a.norm_peer = conversations.peer_key
          ), conversations.last_at),
          message_count = COALESCE((
            SELECT a.msg_cnt FROM agg a
            WHERE a.session_id = conversations.session_id AND a.norm_peer = conversations.peer_key
          ), 1),
          first_unanswered_in_at = NULL,
          updated_at = datetime('now');
      `);

      const hasFts = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = 'message_logs_fts' LIMIT 1")
        .get();
      if (hasFts) {
        try {
          db.exec("INSERT INTO message_logs_fts(message_logs_fts) VALUES('rebuild');");
        } catch {
          // Ignore if FTS table is unavailable in constrained builds
        }
      }
    },
  },
  {
    version: '009',
    name: 'deleted_outbound_quota_ledger',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS deleted_outbound_quota_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_deleted_quota_sess_time
          ON deleted_outbound_quota_ledger(session_id, created_at);
      `);
    },
  },
  {
    version: '010',
    name: 'backup_archive_metadata_and_sha256',
    up(db) {
      addColumnIfMissing(db, 'backup_history', 'format', "TEXT NOT NULL DEFAULT 'db.gz'");
      addColumnIfMissing(db, 'backup_history', 'sha256', 'TEXT');
      addColumnIfMissing(db, 'backup_history', 'schema_version', 'TEXT');
      addColumnIfMissing(db, 'backup_history', 'app_version', 'TEXT');
      addColumnIfMissing(db, 'backup_history', 'manifest_json', 'TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_backup_history_sha256 ON backup_history(sha256)');
    },
  },
];

function getLatestMigrationVersion() {
  return MIGRATIONS.length > 0 ? String(MIGRATIONS[MIGRATIONS.length - 1].version) : '000';
}

function computeMigrationChecksum(m) {
  return crypto.createHash('sha256').update(`${m.version}:${m.name}:${m.up.toString()}`).digest('hex').slice(0, 16);
}

function runMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((r) => String(r.version))
  );

  const insertMigration = db.prepare(
    'INSERT OR IGNORE INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)'
  );

  const newlyApplied = [];
  for (const mig of MIGRATIONS) {
    if (applied.has(mig.version)) continue;
    const prevFk = mig.disableForeignKeys ? Boolean(db.pragma('foreign_keys', { simple: true })) : null;
    if (mig.disableForeignKeys) {
      db.pragma('foreign_keys = OFF');
    }
    try {
      const tx = db.transaction(() => {
        mig.up(db);
        insertMigration.run(mig.version, mig.name, computeMigrationChecksum(mig));
      });
      tx();
    } finally {
      if (mig.disableForeignKeys) {
        db.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
      }
    }
    newlyApplied.push(mig.version);
  }
  return newlyApplied;
}

function listAppliedMigrations(db) {
  return db.prepare('SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC').all();
}

module.exports = {
  MIGRATIONS,
  getLatestMigrationVersion,
  runMigrations,
  listAppliedMigrations,
};
