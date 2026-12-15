'use strict';

const Database = require('better-sqlite3');
const core = require('./core');
const { seedDefaultMessageTokensInDb } = require('./tokens');
const { encryptSecret, decryptSecret, hmacSha256Hex, isEncryptedSecret } = require('../utils/cryptoStore');
const { runMigrations, listAppliedMigrations } = require('./migrator');

const {
  closeDb,
  ensureDirectoryForFile,
  ensureColumn,
  canonicalPeerKey,
} = core;

function backfillMessageLogPeerKeys(db) {
  const fetchStmt = db.prepare('SELECT id, target_number FROM message_logs WHERE peer_key IS NULL LIMIT 5000');
  const upd = db.prepare('UPDATE message_logs SET peer_key = ? WHERE id = ?');
  const tx = db.transaction((rows) => {
    for (const r of rows) {
      upd.run(canonicalPeerKey(r.target_number), r.id);
    }
  });
  for (let pass = 0; pass < 20; pass += 1) {
    const pending = fetchStmt.all();
    if (pending.length === 0) break;
    tx(pending);
    if (pending.length < 5000) break;
  }
}


function initDb(customPath) {
  let db = core.state.dbInstance;

  const dbPath = customPath || process.env.SQLITE_DB_PATH || './data/gateway.db';
  ensureDirectoryForFile(dbPath);

  if (db) {
    db.close();
    core.setDbState({ dbInstance: null });
  }
  core.state.settingsCache.clear();
  core.state.settingsCacheLoaded = false;
  core.state.summaryStatsCache.clear();
  core.state.messageTokenDefaultsCache.clear();

  db = new Database(dbPath);
  core.setDbState({ dbInstance: db, currentDbPath: dbPath });

  // WAL mode + synchronous=NORMAL prevents lock contention and cuts fsync overhead per write.
  if (dbPath !== ':memory:') {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    try {
      db.pragma('mmap_size = 67108864');
    } catch {
      // Ignore mmap_size errors on filesystems without mmap support.
    }
  }
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('temp_store = MEMORY');
  db.pragma('cache_size = -16000');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
      can_create_sessions INTEGER NOT NULL DEFAULT 1,
      max_sessions INTEGER NOT NULL DEFAULT 3,
      is_active INTEGER NOT NULL DEFAULT 1,
      failed_login_count INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      last_login_at TEXT,
      updated_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      account_name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      phone_number TEXT,
      status TEXT NOT NULL DEFAULT 'disconnected',
      api_key TEXT NOT NULL UNIQUE,
      webhook_url TEXT,
      webhook_secret TEXT,
      webhook_events TEXT,
      queue_min_delay_ms INTEGER,
      queue_max_delay_ms INTEGER,
      quiet_hours_respect_override INTEGER,
      device_platform TEXT,
      device_pushname TEXT,
      messages_sent INTEGER NOT NULL DEFAULT 0,
      last_active TEXT,
      created_by_user_id INTEGER,
      updated_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS user_sessions (
      user_id INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      permission TEXT NOT NULL DEFAULT 'operator' CHECK (permission IN ('owner', 'operator', 'agent', 'viewer')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, session_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS message_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT 'outbound',
      target_number TEXT NOT NULL,
      peer_key TEXT,
      sender_jid TEXT,
      message_type TEXT NOT NULL DEFAULT 'text',
      content TEXT,
      media_url TEXT,
      media_mime TEXT,
      media_filename TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      error_message TEXT,
      job_id TEXT,
      wa_message_id TEXT,
      triggered_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS message_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_user_id INTEGER,
      session_id TEXT,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'umum',
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE SET NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS auto_replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      keyword TEXT NOT NULL,
      match_type TEXT NOT NULL DEFAULT 'contains' CHECK (match_type IN ('exact', 'contains', 'regex', 'smart')),
      reply_text TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS scheduled_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      target_number TEXT NOT NULL,
      message_type TEXT NOT NULL DEFAULT 'text',
      content TEXT NOT NULL,
      media_url TEXT,
      scheduled_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dispatched', 'cancelled', 'failed')),
      error_message TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS webhook_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      event TEXT NOT NULL,
      target_url TEXT NOT NULL,
      http_status INTEGER,
      response_snippet TEXT,
      success INTEGER NOT NULL DEFAULT 0,
      attempt INTEGER NOT NULL DEFAULT 1,
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      detail TEXT,
      ip_address TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS gateway_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS session_contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      phone_number TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      notes TEXT,
      custom_fields_json TEXT NOT NULL DEFAULT '{}',
      is_opted_out INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'manual',
      last_messaged_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, phone_number),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS session_contact_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT 'emerald',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, name),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS session_contact_tag_map (
      contact_id INTEGER NOT NULL,
      tag_id INTEGER NOT NULL,
      PRIMARY KEY (contact_id, tag_id),
      FOREIGN KEY (contact_id) REFERENCES session_contacts(id) ON DELETE CASCADE,
      FOREIGN KEY (tag_id) REFERENCES session_contact_tags(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS session_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      group_jid TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      participant_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, group_jid),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS scheduled_campaigns (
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
      target_mode TEXT NOT NULL DEFAULT 'csv' CHECK (target_mode IN ('tag', 'contacts', 'csv')),
      tag_id INTEGER,
      static_targets_json TEXT NOT NULL DEFAULT '[]',
      recurrence TEXT NOT NULL DEFAULT 'once' CHECK (recurrence IN ('once', 'daily', 'weekly', 'monthly', 'cron')),
      scheduled_at TEXT NOT NULL,
      next_run_at TEXT,
      last_run_at TEXT,
      first_due_at TEXT,
      quiet_hours_respect INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'paused', 'cancelled', 'failed')),
      total_targets INTEGER NOT NULL DEFAULT 0,
      dispatched_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE,
      FOREIGN KEY (template_id) REFERENCES message_templates(id) ON DELETE SET NULL,
      FOREIGN KEY (tag_id) REFERENCES session_contact_tags(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS scheduled_campaign_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL,
      run_at TEXT NOT NULL DEFAULT (datetime('now')),
      target_number TEXT NOT NULL,
      contact_name TEXT,
      rendered_message TEXT,
      log_id INTEGER,
      status TEXT NOT NULL DEFAULT 'queued',
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (campaign_id) REFERENCES scheduled_campaigns(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS auto_reply_cooldowns (
      cooldown_key TEXT PRIMARY KEY,
      last_sent_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS inbox_read_state (
      actor_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      peer_key TEXT NOT NULL,
      last_read_log_id INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (actor_key, session_id, peer_key),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS auth_sessions (
      jti TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      session_id TEXT,
      user_id INTEGER,
      scopes_json TEXT NOT NULL DEFAULT '["*"]',
      allowed_ips TEXT,
      expires_at TEXT,
      last_used_at TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS message_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_user_id INTEGER,
      session_id TEXT,
      label TEXT NOT NULL,
      token_text TEXT NOT NULL,
      var_key TEXT,
      default_value TEXT,
      category TEXT NOT NULL DEFAULT 'umum',
      description TEXT,
      sort_order INTEGER NOT NULL DEFAULT 100,
      is_shared INTEGER NOT NULL DEFAULT 1,
      is_system INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE SET NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS poll_votes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      parent_wa_message_id TEXT NOT NULL,
      voter_jid TEXT NOT NULL,
      selected_options_json TEXT NOT NULL DEFAULT '[]',
      interacted_at_ts INTEGER,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, parent_wa_message_id, voter_jid),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_poll_votes_parent ON poll_votes(session_id, parent_wa_message_id);

    CREATE TABLE IF NOT EXISTS inbox_conversations_meta (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      peer_key TEXT NOT NULL,
      assigned_user_id INTEGER,
      ticket_status TEXT NOT NULL DEFAULT 'open' CHECK (ticket_status IN ('open', 'pending', 'resolved')),
      is_archived INTEGER NOT NULL DEFAULT 0,
      is_muted INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, peer_key),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE,
      FOREIGN KEY (assigned_user_id) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_inbox_meta_assign ON inbox_conversations_meta(session_id, assigned_user_id, ticket_status);

    CREATE TABLE IF NOT EXISTS inbox_internal_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      peer_key TEXT NOT NULL,
      author_user_id INTEGER,
      author_name TEXT NOT NULL DEFAULT 'System',
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE,
      FOREIGN KEY (author_user_id) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_inbox_notes_peer ON inbox_internal_notes(session_id, peer_key, id);

    CREATE TABLE IF NOT EXISTS global_blocklist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone_number TEXT NOT NULL UNIQUE,
      reason TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      created_by_user_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (created_by_user_id) REFERENCES users(id) ON DELETE SET NULL
    );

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

    CREATE INDEX IF NOT EXISTS idx_global_blocklist_phone ON global_blocklist(phone_number);
    CREATE INDEX IF NOT EXISTS idx_api_send_logs_created ON api_send_logs(id DESC);
    CREATE INDEX IF NOT EXISTS idx_api_send_logs_session_id ON api_send_logs(session_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_api_send_logs_created_at ON api_send_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_api_send_logs_outcome ON api_send_logs(outcome, id DESC);
    CREATE INDEX IF NOT EXISTS idx_api_send_logs_key_fp ON api_send_logs(key_fingerprint, id DESC);
    CREATE INDEX IF NOT EXISTS idx_api_send_logs_log_id ON api_send_logs(log_id);

    CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
    CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users(LOWER(username));
    CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
    CREATE INDEX IF NOT EXISTS idx_sessions_api_key ON sessions(api_key);
    CREATE INDEX IF NOT EXISTS idx_user_sessions_session ON user_sessions(session_id);
    CREATE INDEX IF NOT EXISTS idx_logs_session_created ON message_logs(session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_logs_session_id_desc ON message_logs(session_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_logs_status_id_desc ON message_logs(status, id DESC);
    CREATE INDEX IF NOT EXISTS idx_logs_dir_id_desc ON message_logs(direction, id DESC);
    CREATE INDEX IF NOT EXISTS idx_logs_session_dir_status_created ON message_logs(session_id, direction, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_logs_session_dir_created_status ON message_logs(session_id, direction, created_at DESC, status);
    CREATE INDEX IF NOT EXISTS idx_logs_session_status_id ON message_logs(session_id, status, id DESC);
    CREATE INDEX IF NOT EXISTS idx_logs_job_id ON message_logs(job_id);
    CREATE INDEX IF NOT EXISTS idx_logs_target ON message_logs(session_id, target_number, id DESC);
    CREATE INDEX IF NOT EXISTS idx_logs_created ON message_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_logs_wa_id ON message_logs(wa_message_id);
    CREATE INDEX IF NOT EXISTS idx_autoreply_session ON auto_replies(session_id, is_active);
    CREATE INDEX IF NOT EXISTS idx_schedule_due ON scheduled_messages(status, scheduled_at);
    CREATE INDEX IF NOT EXISTS idx_schedule_status_created ON scheduled_messages(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_webhook_logs_session ON webhook_logs(session_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_webhook_logs_created ON webhook_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(id DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_contacts_session ON session_contacts(session_id, name);
    CREATE INDEX IF NOT EXISTS idx_contacts_session_id_desc ON session_contacts(session_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_contacts_session_optout ON session_contacts(session_id, is_opted_out, id DESC);
    CREATE INDEX IF NOT EXISTS idx_contacts_opted_phone ON session_contacts(is_opted_out, phone_number);
    CREATE INDEX IF NOT EXISTS idx_tag_map_tag_contact ON session_contact_tag_map(tag_id, contact_id);
    CREATE INDEX IF NOT EXISTS idx_groups_session ON session_groups(session_id, name);
    CREATE INDEX IF NOT EXISTS idx_tags_session ON session_contact_tags(session_id, name);
    CREATE INDEX IF NOT EXISTS idx_tags_session_lower_name ON session_contact_tags(session_id, LOWER(name));
    CREATE INDEX IF NOT EXISTS idx_campaigns_due ON scheduled_campaigns(status, next_run_at);
    CREATE INDEX IF NOT EXISTS idx_campaign_runs_campaign ON scheduled_campaign_runs(campaign_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_campaign_runs_created ON scheduled_campaign_runs(created_at);
    CREATE INDEX IF NOT EXISTS idx_autoreply_cd_exp ON auto_reply_cooldowns(expires_at);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id, revoked_at, expires_at);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_exp ON auth_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
    CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id, is_active);
    CREATE INDEX IF NOT EXISTS idx_api_keys_session ON api_keys(session_id, is_active);
    CREATE INDEX IF NOT EXISTS idx_message_tokens_scope ON message_tokens(session_id, is_shared, sort_order, id);
  `);

  const hadTemplateSharedCol = db
    .prepare('PRAGMA table_info(message_templates)')
    .all()
    .some((c) => c.name === 'is_shared');

  ensureColumn(db, 'users', 'token_version', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'users', 'failed_login_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'users', 'locked_until', 'TEXT');
  ensureColumn(db, 'users', 'updated_at', 'TEXT');
  ensureColumn(db, 'users', 'totp_enabled', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'users', 'totp_secret_enc', 'TEXT');
  ensureColumn(db, 'users', 'totp_recovery_codes_json', 'TEXT');
  ensureColumn(db, 'users', 'totp_last_step', 'INTEGER');
  ensureColumn(db, 'sessions', 'api_key_hash', 'TEXT');
  ensureColumn(db, 'sessions', 'created_by_user_id', 'INTEGER');
  ensureColumn(db, 'sessions', 'daily_limit', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sessions', 'groups_synced_at', 'TEXT');
  ensureColumn(db, 'sessions', 'webhook_secret', 'TEXT');
  ensureColumn(db, 'sessions', 'webhook_events', 'TEXT');
  ensureColumn(db, 'sessions', 'queue_min_delay_ms', 'INTEGER');
  ensureColumn(db, 'sessions', 'queue_max_delay_ms', 'INTEGER');
  ensureColumn(db, 'sessions', 'quiet_hours_respect_override', 'INTEGER');
  ensureColumn(db, 'sessions', 'device_platform', 'TEXT');
  ensureColumn(db, 'sessions', 'device_pushname', 'TEXT');
  ensureColumn(db, 'sessions', 'queue_manual_paused', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sessions', 'hourly_limit', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sessions', 'warmup_enabled', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sessions', 'warmup_start_date', 'TEXT');
  ensureColumn(db, 'sessions', 'warmup_initial_limit', 'INTEGER NOT NULL DEFAULT 20');
  ensureColumn(db, 'sessions', 'warmup_daily_increment', 'INTEGER NOT NULL DEFAULT 20');
  ensureColumn(db, 'sessions', 'warmup_max_limit', 'INTEGER NOT NULL DEFAULT 500');
  ensureColumn(db, 'sessions', 'auto_reject_calls', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sessions', 'call_reject_message', 'TEXT');
  ensureColumn(db, 'sessions', 'is_hibernated', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sessions', 'updated_at', 'TEXT');
  ensureColumn(db, 'message_logs', 'triggered_by', 'TEXT');
  ensureColumn(db, 'message_logs', 'peer_key', 'TEXT');
  ensureColumn(db, 'message_logs', 'sender_jid', 'TEXT');
  ensureColumn(db, 'message_logs', 'media_url', 'TEXT');
  ensureColumn(db, 'message_logs', 'media_mime', 'TEXT');
  ensureColumn(db, 'message_logs', 'media_filename', 'TEXT');
  ensureColumn(db, 'message_logs', 'media_items_json', "TEXT DEFAULT '[]'");
  ensureColumn(db, 'message_logs', 'idempotency_key', 'TEXT');
  ensureColumn(db, 'message_logs', 'quoted_message_id', 'TEXT');
  ensureColumn(db, 'message_logs', 'reactions_json', "TEXT DEFAULT '[]'");
  ensureColumn(db, 'message_logs', 'is_revoked', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'message_logs', 'edited_at', 'TEXT');
  ensureColumn(db, 'message_logs', 'media_ids_json', "TEXT DEFAULT '[]'");
  ensureColumn(db, 'message_logs', 'poll_options_json', "TEXT DEFAULT '[]'");
  ensureColumn(db, 'scheduled_messages', 'first_due_at', 'TEXT');
  ensureColumn(db, 'scheduled_messages', 'media_items_json', "TEXT DEFAULT '[]'");
  ensureColumn(db, 'scheduled_messages', 'send_options_json', "TEXT DEFAULT '{}'");
  ensureColumn(db, 'scheduled_campaigns', 'media_items_json', "TEXT DEFAULT '[]'");
  ensureColumn(db, 'scheduled_campaigns', 'send_options_json', "TEXT DEFAULT '{}'");
  ensureColumn(db, 'scheduled_campaigns', 'recurrence_anchor_at', 'TEXT');
  ensureColumn(db, 'scheduled_campaigns', 'active_batch_id', 'TEXT');
  ensureColumn(db, 'scheduled_campaign_runs', 'batch_id', 'TEXT');
  ensureColumn(db, 'message_templates', 'variants_json', "TEXT DEFAULT '[]'");
  ensureColumn(db, 'message_templates', 'is_shared', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'auto_replies', 'media_url', 'TEXT');
  ensureColumn(db, 'auto_replies', 'active_start', 'TEXT');
  ensureColumn(db, 'auto_replies', 'active_end', 'TEXT');
  ensureColumn(db, 'auto_replies', 'cooldown_seconds', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'auto_replies', 'priority', 'INTEGER NOT NULL DEFAULT 100');
  ensureColumn(db, 'auto_replies', 'active_days', 'TEXT');
  ensureColumn(db, 'auto_replies', 'reply_as_quote', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'auto_replies', 'allow_groups', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'auto_replies', 'is_fallback', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'auto_replies', 'hit_count', 'INTEGER NOT NULL DEFAULT 0');

  const arSchemaRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'auto_replies'")
    .get();
  if (arSchemaRow?.sql && (!arSchemaRow.sql.includes("'regex'") || !arSchemaRow.sql.includes("'smart'"))) {
    db.pragma('foreign_keys = OFF');
    try {
      db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE auto_replies_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          keyword TEXT NOT NULL,
          match_type TEXT NOT NULL DEFAULT 'contains' CHECK (match_type IN ('exact', 'contains', 'regex', 'smart')),
          reply_text TEXT NOT NULL,
          is_active INTEGER NOT NULL DEFAULT 1,
          media_url TEXT,
          active_start TEXT,
          active_end TEXT,
          cooldown_seconds INTEGER NOT NULL DEFAULT 0,
          priority INTEGER NOT NULL DEFAULT 100,
          active_days TEXT,
          reply_as_quote INTEGER NOT NULL DEFAULT 1,
          allow_groups INTEGER NOT NULL DEFAULT 0,
          is_fallback INTEGER NOT NULL DEFAULT 0,
          hit_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
        );
        INSERT INTO auto_replies_new (
          id, session_id, keyword, match_type, reply_text, is_active,
          media_url, active_start, active_end, cooldown_seconds,
          priority, active_days, reply_as_quote, allow_groups, is_fallback, hit_count,
          created_at, updated_at
        )
        SELECT
          id, session_id, keyword, match_type, reply_text, is_active,
          media_url, active_start, active_end, cooldown_seconds,
          priority, active_days, reply_as_quote, allow_groups, is_fallback, hit_count,
          created_at, updated_at
        FROM auto_replies;
        DROP TABLE auto_replies;
        ALTER TABLE auto_replies_new RENAME TO auto_replies;
        CREATE INDEX IF NOT EXISTS idx_autoreply_session ON auto_replies(session_id, is_active);
        COMMIT;
      `);
    } catch (migErr) {
      try { db.exec('ROLLBACK'); } catch {}
      throw migErr;
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
  ensureColumn(db, 'webhook_logs', 'payload_json', 'TEXT');
  ensureColumn(db, 'webhook_logs', 'status_reason', 'TEXT');
  ensureColumn(db, 'message_logs', 'is_starred', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'message_logs', 'send_options_json', 'TEXT');
  ensureColumn(db, 'message_logs', 'source_channel', 'TEXT');
  ensureColumn(db, 'message_logs', 'api_key_prefix', 'TEXT');
  ensureColumn(db, 'inbox_conversations_meta', 'is_archived', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'inbox_conversations_meta', 'is_muted', 'INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_api_key_hash ON sessions(api_key_hash)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_logs_source_channel ON message_logs(source_channel, id DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_logs_triggered_by ON message_logs(triggered_by, id DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_logs_session_peer ON message_logs(session_id, peer_key, id DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_logs_peer_id ON message_logs(peer_key, id DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_logs_created_peer ON message_logs(created_at, peer_key)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_logs_session_peer_dir_id ON message_logs(session_id, peer_key, direction, id DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_logs_inbox_unread ON message_logs(session_id, direction, peer_key, id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_logs_session_waid ON message_logs(session_id, wa_message_id)');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_logs_idempotency ON message_logs(session_id, idempotency_key)'
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_templates_scope ON message_templates(session_id, owner_user_id, is_shared, id DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_schedule_session_due ON scheduled_messages(session_id, status, scheduled_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_campaigns_session_due ON scheduled_campaigns(session_id, status, id DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_webhook_logs_session_success ON webhook_logs(session_id, success, id DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_webhook_logs_session_event ON webhook_logs(session_id, event)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action, id DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor, id DESC)');
  db.exec("CREATE INDEX IF NOT EXISTS idx_logs_local_media ON message_logs(media_url) WHERE media_url LIKE 'local://%'");
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_logs_peer_null ON message_logs(id) WHERE peer_key IS NULL'
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_campaign_runs_batch ON scheduled_campaign_runs(campaign_id, batch_id)');

  if (!hadTemplateSharedCol) {
    db
      .prepare('UPDATE message_templates SET is_shared = 1 WHERE owner_user_id IS NULL AND session_id IS NULL')
      .run();
  }

  backfillMessageLogPeerKeys(db);

  const seedSetting = db.prepare(
    'INSERT OR IGNORE INTO gateway_settings (key, value) VALUES (?, ?)'
  );
  seedSetting.run('queue_min_delay_ms', String(process.env.QUEUE_MIN_DELAY_MS ?? '2500'));
  seedSetting.run('queue_max_delay_ms', String(process.env.QUEUE_MAX_DELAY_MS ?? '5500'));
  seedSetting.run('log_retention_days', '90');
  seedSetting.run('auto_prune_enabled', 'false');
  seedSetting.run('typing_simulation_enabled', 'true');
  seedSetting.run('quiet_hours_enabled', 'false');
  seedSetting.run('quiet_hours_start', '21:00');
  seedSetting.run('quiet_hours_end', '07:00');
  seedSetting.run('batch_cooldown_every', '0');
  seedSetting.run('batch_cooldown_ms', '30000');
  seedSetting.run('auto_optout_enabled', 'true');
  seedSetting.run('global_optout_enabled', 'false');
  seedSetting.run('auto_optout_keywords', 'STOP,BERHENTI,UNSUB,UNSUBSCRIBE');
  seedSetting.run('auto_optout_resubscribe_keywords', 'MULAI,AKTIFKAN,SUBSCRIBE');
  seedSetting.run('auto_optout_reply', 'Anda telah berhenti menerima pesan siaran otomatis. Balas MULAI atau AKTIFKAN kapan saja untuk berlangganan kembali.');
  seedSetting.run('auto_resubscribe_reply', 'Terima kasih, nomor Anda telah diaktifkan kembali untuk menerima pesan informasi.');
  seedSetting.run('human_handoff_minutes', String(process.env.HUMAN_HANDOFF_MINUTES ?? '60'));
  seedSetting.run(
    'human_handoff_on_manual_reply',
    String(process.env.HUMAN_HANDOFF_ON_MANUAL_REPLY ?? 'false').toLowerCase() === 'true' ? 'true' : 'false'
  );
  seedSetting.run('auto_backup_enabled', String(process.env.AUTO_BACKUP_ENABLED ?? 'false'));
  seedSetting.run('auto_backup_interval_hours', String(process.env.AUTO_BACKUP_INTERVAL_HOURS ?? '24'));
  seedSetting.run('auto_backup_keep_count', String(process.env.AUTO_BACKUP_KEEP_COUNT ?? '14'));
  seedSetting.run('auto_backup_encrypt', String(process.env.AUTO_BACKUP_ENCRYPT ?? 'false'));
  seedSetting.run('ai_fallback_enabled', 'false');
  seedSetting.run('ai_fallback_webhook_url', '');
  seedSetting.run('default_daily_limit', '0');
  seedSetting.run('max_media_disk_mb', '0');
  seedSetting.run('admin_alert_webhook_url', '');
  seedSetting.run('admin_alert_disk_mb', '0');
  seedSetting.run('admin_alert_wa_number', '');
  seedSetting.run('admin_alert_wa_session_id', '');
  seedSetting.run('auto_backup_cron', String(process.env.AUTO_BACKUP_CRON ?? ''));
  seedSetting.run('max_browser_rss_mb', String(process.env.MAX_BROWSER_RSS_MB ?? '0'));
  seedSetting.run('chromium_cache_prune_enabled', String(process.env.CHROMIUM_CACHE_PRUNE_ENABLED ?? 'true'));
  seedSetting.run(
    'strict_media_magic',
    String(process.env.STRICT_MEDIA_MAGIC ?? (process.env.NODE_ENV === 'production' ? 'true' : 'false')).toLowerCase() === 'true'
      ? 'true'
      : 'false'
  );
  seedSetting.run('allow_insecure_tls_hosts', String(process.env.ALLOW_INSECURE_TLS_HOSTS ?? '').trim());
  seedSetting.run(
    'allow_insecure_internal_tls',
    String(process.env.ALLOW_INSECURE_INTERNAL_TLS ?? 'false').toLowerCase() === 'true' ? 'true' : 'false'
  );
  seedSetting.run('allow_public_registration', String(process.env.ALLOW_PUBLIC_REGISTRATION ?? 'true'));
  seedSetting.run(
    'registration_default_can_create',
    String(process.env.REGISTRATION_DEFAULT_CAN_CREATE ?? 'true')
  );
  seedSetting.run(
    'registration_default_max_sessions',
    String(process.env.REGISTRATION_DEFAULT_MAX_SESSIONS ?? process.env.DEFAULT_USER_MAX_SESSIONS ?? '3')
  );

  // Idempotent encryption-at-rest migration for legacy plaintext session secrets.
  const sessionSecretRows = db
    .prepare('SELECT session_id, api_key, api_key_hash, webhook_secret FROM sessions')
    .all();
  const pendingMigrations = sessionSecretRows.filter(
    (r) =>
      !isEncryptedSecret(r.api_key) ||
      !r.api_key_hash ||
      (r.webhook_secret && !isEncryptedSecret(r.webhook_secret))
  );
  if (pendingMigrations.length > 0) {
    const updSecret = db.prepare(
      'UPDATE sessions SET api_key = ?, api_key_hash = ?, webhook_secret = ? WHERE session_id = ?'
    );
    const migTx = db.transaction((rows) => {
      for (const r of rows) {
        const apiEncrypted = isEncryptedSecret(r.api_key);
        const decApi = apiEncrypted ? decryptSecret(r.api_key) : String(r.api_key || '').trim();
        const plainApi = apiEncrypted ? decApi : String(r.api_key || '');
        const keyHash = plainApi ? hmacSha256Hex(plainApi) : r.api_key_hash;
        const encApi = plainApi ? (apiEncrypted ? r.api_key : encryptSecret(plainApi)) : r.api_key;
        const whEncrypted = r.webhook_secret ? isEncryptedSecret(r.webhook_secret) : false;
        const decWh = r.webhook_secret ? (whEncrypted ? decryptSecret(r.webhook_secret) : r.webhook_secret) : null;
        const encWh = r.webhook_secret
          ? whEncrypted
            ? r.webhook_secret
            : encryptSecret(decWh)
          : null;
        updSecret.run(encApi, keyHash, encWh, r.session_id);
      }
    });
    migTx(pendingMigrations);
  }

  // Optional FTS5 full-text indexes (trigram tokenizer for fast substring search on logs & contacts).
  let ftsReady = false;
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS message_logs_fts USING fts5(
        session_id,
        target_number,
        peer_key,
        content,
        content='message_logs',
        content_rowid='id',
        tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS trg_msg_logs_fts_ai AFTER INSERT ON message_logs BEGIN
        INSERT INTO message_logs_fts(rowid, session_id, target_number, peer_key, content)
        VALUES (new.id, COALESCE(new.session_id,''), COALESCE(new.target_number,''), COALESCE(new.peer_key,''), COALESCE(new.content,''));
      END;
      CREATE TRIGGER IF NOT EXISTS trg_msg_logs_fts_ad AFTER DELETE ON message_logs BEGIN
        INSERT INTO message_logs_fts(message_logs_fts, rowid, session_id, target_number, peer_key, content)
        VALUES ('delete', old.id, COALESCE(old.session_id,''), COALESCE(old.target_number,''), COALESCE(old.peer_key,''), COALESCE(old.content,''));
      END;
      CREATE TRIGGER IF NOT EXISTS trg_msg_logs_fts_au AFTER UPDATE OF session_id, target_number, peer_key, content ON message_logs BEGIN
        INSERT INTO message_logs_fts(message_logs_fts, rowid, session_id, target_number, peer_key, content)
        VALUES ('delete', old.id, COALESCE(old.session_id,''), COALESCE(old.target_number,''), COALESCE(old.peer_key,''), COALESCE(old.content,''));
        INSERT INTO message_logs_fts(rowid, session_id, target_number, peer_key, content)
        VALUES (new.id, COALESCE(new.session_id,''), COALESCE(new.target_number,''), COALESCE(new.peer_key,''), COALESCE(new.content,''));
      END;

      CREATE VIRTUAL TABLE IF NOT EXISTS session_contacts_fts USING fts5(
        session_id UNINDEXED,
        phone_number,
        name,
        notes,
        custom_fields_json,
        content='session_contacts',
        content_rowid='id',
        tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS trg_contacts_fts_ai AFTER INSERT ON session_contacts BEGIN
        INSERT INTO session_contacts_fts(rowid, session_id, phone_number, name, notes, custom_fields_json)
        VALUES (new.id, new.session_id, COALESCE(new.phone_number,''), COALESCE(new.name,''), COALESCE(new.notes,''), COALESCE(new.custom_fields_json,''));
      END;
      CREATE TRIGGER IF NOT EXISTS trg_contacts_fts_ad AFTER DELETE ON session_contacts BEGIN
        INSERT INTO session_contacts_fts(session_contacts_fts, rowid, session_id, phone_number, name, notes, custom_fields_json)
        VALUES ('delete', old.id, old.session_id, COALESCE(old.phone_number,''), COALESCE(old.name,''), COALESCE(old.notes,''), COALESCE(old.custom_fields_json,''));
      END;
      CREATE TRIGGER IF NOT EXISTS trg_contacts_fts_au AFTER UPDATE OF session_id, phone_number, name, notes, custom_fields_json ON session_contacts BEGIN
        INSERT INTO session_contacts_fts(session_contacts_fts, rowid, session_id, phone_number, name, notes, custom_fields_json)
        VALUES ('delete', old.id, old.session_id, COALESCE(old.phone_number,''), COALESCE(old.name,''), COALESCE(old.notes,''), COALESCE(old.custom_fields_json,''));
        INSERT INTO session_contacts_fts(rowid, session_id, phone_number, name, notes, custom_fields_json)
        VALUES (new.id, new.session_id, COALESCE(new.phone_number,''), COALESCE(new.name,''), COALESCE(new.notes,''), COALESCE(new.custom_fields_json,''));
      END;
    `);
    const ftsBackfilled = db
      .prepare("SELECT value FROM gateway_settings WHERE key = 'fts5_backfilled_v1'")
      .get();
    if (!ftsBackfilled) {
      db.exec("INSERT INTO message_logs_fts(message_logs_fts) VALUES('rebuild');");
      db.exec("INSERT INTO session_contacts_fts(session_contacts_fts) VALUES('rebuild');");
      seedSetting.run('fts5_backfilled_v1', '1');
    }
    ftsReady = true;
  } catch (ftsErr) {
    console.warn(`[DB] FTS5 tidak aktif (fallback ke LIKE): ${ftsErr.message}`);
    ftsReady = false;
  }
  core.setDbState({ fts5Available: ftsReady });

  const tokensSeededV1 = db
    .prepare("SELECT value FROM gateway_settings WHERE key = 'message_tokens_seeded_v1'")
    .get();
  const tokensSeededV2 = db
    .prepare("SELECT value FROM gateway_settings WHERE key = 'message_tokens_seeded_v2'")
    .get();
  if (!tokensSeededV2) {
    // Only add newly introduced v2 defaults if upgrading an already-seeded v1 DB so user deletions stay respected.
    seedDefaultMessageTokensInDb(db, { minSortOrder: tokensSeededV1 ? 80 : null });
    seedSetting.run('message_tokens_seeded_v1', '1');
    seedSetting.run('message_tokens_seeded_v2', '1');
  }

  const appliedMigrations = runMigrations(db);
  if (Array.isArray(appliedMigrations) && appliedMigrations.includes('008')) {
    try {
      const fs = require('fs');
      const path = require('path');
      const mediaStore = require('../utils/mediaStore');
      const inboundMediaDir = path.join(mediaStore.getMediaBaseDir(), 'inbound');
      if (fs.existsSync(inboundMediaDir)) {
        fs.rmSync(inboundMediaDir, { recursive: true, force: true });
      }
    } catch {
      // Non-fatal if inbound media folder cleanup is skipped under read-only mount.
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_webhook_logs_session_status ON webhook_logs(session_id, status, id DESC)');
  core.invalidateRuntimeCaches('all');

  return db;
}


core.registerInitDb(initDb);

module.exports = {
  initDb,
  listSchemaMigrations: () => listAppliedMigrations(core.getDb()),
};
