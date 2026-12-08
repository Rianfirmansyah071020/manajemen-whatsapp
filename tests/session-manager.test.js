const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (!process.env.NODE_ENV) process.env.NODE_ENV = 'test';
if (process.env.REDIS_ENABLED === undefined) process.env.REDIS_ENABLED = 'false';

const db = require('../src/config/db');
const { SessionManager, normalizePhoneDigits } = require('../src/services/SessionManager');

test('normalizePhoneDigits normalizes Indonesian 08 and international prefixes', () => {
  assert.equal(normalizePhoneDigits('081234567890'), '6281234567890');
  assert.equal(normalizePhoneDigits('+62 812-3456-7890'), '6281234567890');
  assert.equal(normalizePhoneDigits('6281234567890'), '6281234567890');
});

test('SessionManager.restoreAllSessions staggers startups with delay between sessions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-restore-test-'));
  const dbPath = path.join(dir, 'restore.db');
  const prevDelay = process.env.SESSION_RESTORE_DELAY_MS;
  process.env.SESSION_RESTORE_DELAY_MS = '70';

  const sm = new SessionManager();
  try {
    db.initDb(dbPath);
    db.createSession({
      session_id: 's1',
      account_name: 'S1',
      api_key: 'k1',
      status: 'connected',
    });
    db.createSession({
      session_id: 's2',
      account_name: 'S2',
      api_key: 'k2',
      status: 'authenticated',
    });
    db.createSession({
      session_id: 's3',
      account_name: 'S3',
      api_key: 'k3',
      status: 'logged_out',
    });

    const starts = [];
    sm.startSession = async (sid) => {
      starts.push({ sid, at: Date.now() });
      return db.getSessionById(sid);
    };

    const result = await sm.restoreAllSessions();
    assert.equal(result.restoredCount, 2);
    assert.deepEqual(
      starts.map((s) => s.sid),
      ['s1', 's2']
    );
    assert.ok(starts[1].at - starts[0].at >= 55, 'Second restore must be staggered');
  } finally {
    if (prevDelay === undefined) {
      delete process.env.SESSION_RESTORE_DELAY_MS;
    } else {
      process.env.SESSION_RESTORE_DELAY_MS = prevDelay;
    }
    db.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
