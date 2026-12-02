'use strict';

const Database = require('better-sqlite3');
const core = require('./core');
const { seedDefaultMessageTokensInDb } = require('./tokens');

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
      permission TEXT NOT NULL DEFAULT 'operator' CHECK (permission IN ('owner', 'operator')),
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
      match_type TEXT NOT NULL DEFAULT 'contains' CHECK (match_type IN ('exact', 'contains')),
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
      recurrence TEXT NOT NULL DEFAULT 'once' CHECK (recurrence IN ('once', 'daily', 'weekly', 'monthly')),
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
    CREATE INDEX IF NOT EXISTS idx_logs_session_peer_dir_id ON message_logs(session_id, peer_key, direction, id DESC);
    CREATE INDEX IF NOT EXISTS idx_logs_inbox_unread ON message_logs(session_id, direction, peer_key, id);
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
    CREATE INDEX IF NOT EXISTS idx_tag_map_tag_contact ON session_contact_tag_map(tag_id, contact_id);
    CREATE INDEX IF NOT EXISTS idx_groups_session ON session_groups(session_id, name);
    CREATE INDEX IF NOT EXISTS idx_tags_session ON session_contact_tags(session_id, name);
    CREATE INDEX IF NOT EXISTS idx_tags_session_lower_name ON session_contact_tags(session_id, LOWER(name));
    CREATE INDEX IF NOT EXISTS idx_campaigns_due ON scheduled_campaigns(status, next_run_at);
    CREATE INDEX IF NOT EXISTS idx_campaign_runs_campaign ON scheduled_campaign_runs(campaign_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_campaign_runs_created ON scheduled_campaign_runs(created_at);
    CREATE INDEX IF NOT EXISTS idx_autoreply_cd_exp ON auto_reply_cooldowns(expires_at);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id, revoked_at, expires_at);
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
  ensureColumn(db, 'scheduled_campaigns', 'media_items_json', "TEXT DEFAULT '[]'");
  ensureColumn(db, 'scheduled_campaigns', 'recurrence_anchor_at', 'TEXT');
  ensureColumn(db, 'scheduled_campaigns', 'active_batch_id', 'TEXT');
  ensureColumn(db, 'scheduled_campaign_runs', 'batch_id', 'TEXT');
  ensureColumn(db, 'message_templates', 'variants_json', "TEXT DEFAULT '[]'");
  ensureColumn(db, 'message_templates', 'is_shared', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'auto_replies', 'media_url', 'TEXT');
  ensureColumn(db, 'auto_replies', 'active_start', 'TEXT');
  ensureColumn(db, 'auto_replies', 'active_end', 'TEXT');
  ensureColumn(db, 'auto_replies', 'cooldown_seconds', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'webhook_logs', 'payload_json', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_logs_session_peer ON message_logs(session_id, peer_key, id DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_logs_session_waid ON message_logs(session_id, wa_message_id)');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_logs_idempotency ON message_logs(session_id, idempotency_key)'
  );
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
  seedSetting.run('auto_optout_keywords', 'STOP,BERHENTI,UNSUB,UNSUBSCRIBE');
  seedSetting.run('default_daily_limit', '0');
  seedSetting.run('allow_public_registration', String(process.env.ALLOW_PUBLIC_REGISTRATION ?? 'true'));
  seedSetting.run(
    'registration_default_can_create',
    String(process.env.REGISTRATION_DEFAULT_CAN_CREATE ?? 'true')
  );
  seedSetting.run(
    'registration_default_max_sessions',
    String(process.env.REGISTRATION_DEFAULT_MAX_SESSIONS ?? process.env.DEFAULT_USER_MAX_SESSIONS ?? '3')
  );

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

  return db;
}


core.registerInitDb(initDb);

module.exports = {
  initDb,
};
