'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'bak2p-master-key';
process.env.AUTH_TOKEN_SECRET = 'bak2p-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const cryptoStore = require('../src/utils/cryptoStore');
const BackupService = require('../src/services/BackupService');
const { loginLimiter } = require('../src/controllers/authController');
const { createApp } = require('../src/app');

function extractCookieValue(setCookies, name) {
  for (const raw of setCookies || []) {
    const first = String(raw).split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq).trim() === name) {
      return first.slice(eq + 1).trim();
    }
  }
  return '';
}

function buildCookieHeader(setCookies) {
  return (setCookies || []).map((c) => String(c).split(';')[0]).join('; ');
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function findChromeExecutable() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore missing path
    }
  }
  return null;
}

async function postBackupPrepareMultipart(baseUrl, { headers = {}, fileBuffer, filename, decryptionKey = '' }) {
  const form = new FormData();
  if (decryptionKey) form.append('decryption_key', decryptionKey);
  form.append('file', new Blob([fileBuffer], { type: 'application/octet-stream' }), filename);
  return fetch(`${baseUrl}/api/system/backups/import/prepare`, {
    method: 'POST',
    headers,
    body: form,
  });
}

test('Backup formats (.db/.db.gz/.db.gz.enc), SHA-256 manifest, 2-phase Prepare->Commit, CSRF, RBAC, rollback & UI wizard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bak2p-'));
  const dbPath = path.join(tmpDir, 'active.db');
  const backupDir = path.join(tmpDir, 'backups');

  const prevBackupDir = process.env.AUTO_BACKUP_DIR;
  const prevMaxImport = process.env.MAX_BACKUP_IMPORT_BYTES;
  const prevTtl = process.env.BACKUP_IMPORT_PREPARE_TTL_MS;
  process.env.AUTO_BACKUP_DIR = backupDir;
  loginLimiter.attempts.clear();

  const { server } = createApp({ skipRestore: true, dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const masterHeaders = { 'X-API-Key': 'bak2p-master-key', 'Content-Type': 'application/json' };
  const masterUploadHeaders = { 'X-API-Key': 'bak2p-master-key' };

  try {
    // Log in via browser cookie flow (gets wa_gw_token + wa_gw_csrf)
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(loginRes.status, 200);
    const adminSetCookies = typeof loginRes.headers.getSetCookie === 'function' ? loginRes.headers.getSetCookie() : [];
    const adminCookie = buildCookieHeader(adminSetCookies);
    const adminCsrf = extractCookieValue(adminSetCookies, 'wa_gw_csrf');
    assert.ok(adminCookie && adminCsrf, 'Admin login must issue cookie + CSRF token');

    // Create baseline State A data (session + contact + template)
    db.createSession({
      session_id: 's-state-a',
      account_name: 'Akun Baseline A',
      api_key: 'key-state-a',
      status: 'connected',
    });
    db.upsertSessionContact({
      session_id: 's-state-a',
      phone_number: '628111111111',
      name: 'Pelanggan Baseline',
    });

    // 1. Test .db, .db.gz, .db.gz.enc backups, SHA-256 checksum & manifest metadata
    for (const fmt of ['db', 'db.gz', 'db.gz.enc']) {
      const runRes = await fetch(`${baseUrl}/api/system/backups/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminCsrf },
        body: JSON.stringify({ format: fmt }),
      });
      assert.equal(runRes.status, 201, `Backup format ${fmt} must succeed`);
      const rec = (await runRes.json()).data;
      assert.equal(rec.format, fmt);
      assert.equal(rec.encrypted, fmt === 'db.gz.enc');
      assert.ok(/^[a-f0-9]{64}$/.test(rec.sha256), `SHA-256 must be 64-hex for ${fmt}`);
      assert.equal(rec.sha256, sha256File(rec.file_path));
      assert.equal(rec.schema_version, '010');
      assert.ok(rec.manifest && rec.manifest.sqliteSha256 && rec.manifest.archiveSha256 === rec.sha256);

      // Verify authorized download headers (Content-Disposition: attachment & X-Backup-SHA256)
      const dlRes = await fetch(`${baseUrl}/api/system/backups/${rec.id}/download`, {
        headers: masterUploadHeaders,
      });
      assert.equal(dlRes.status, 200);
      assert.match(dlRes.headers.get('content-disposition') || '', /attachment/i);
      assert.equal(dlRes.headers.get('x-backup-sha256'), rec.sha256);
      const dlBuf = Buffer.from(await dlRes.arrayBuffer());
      assert.equal(crypto.createHash('sha256').update(dlBuf).digest('hex'), rec.sha256);

      // Verify manifest endpoint
      const mfRes = await fetch(`${baseUrl}/api/system/backups/${rec.id}/manifest`, {
        headers: masterUploadHeaders,
      });
      assert.equal(mfRes.status, 200);
      const mfJson = await mfRes.json();
      assert.equal(mfJson.data.sha256, rec.sha256);
      assert.equal(mfJson.data.manifest.rowCounts.sessions >= 1, true);
    }

    // Ad-hoc format download & invalid format check
    const adHocEncRes = await fetch(`${baseUrl}/api/system/backup?format=db.gz.enc`, {
      headers: masterUploadHeaders,
    });
    assert.equal(adHocEncRes.status, 200);
    assert.equal(Buffer.from(await adHocEncRes.arrayBuffer()).subarray(0, 5).toString('utf8'), 'WABK1');

    const badFormatRes = await fetch(`${baseUrl}/api/system/backup?format=zip`, {
      headers: masterUploadHeaders,
    });
    assert.equal(badFormatRes.status, 400);

    // Path traversal guard test
    assert.throws(() => BackupService._ensureSafeChildPath(backupDir, path.join(backupDir, '..', 'escape.db')));

    // Save clean State A backup file buffers for import tests
    const listAfterBak = await (await fetch(`${baseUrl}/api/system/backups?limit=10`, { headers: masterUploadHeaders })).json();
    const stateAGzRec = listAfterBak.data.backups.find((b) => b.format === 'db.gz');
    const stateARawGzBuf = fs.readFileSync(stateAGzRec.file_path);

    // Also craft an encrypted backup using an alternate external secret (cross-instance scenario)
    const externalKey = 'external-instance-secret-key-999';
    const stateAExternalEncBuf = cryptoStore.encryptBinaryBuffer(stateARawGzBuf, externalKey);

    // 2. RBAC & CSRF security checks
    const userCreateRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: masterHeaders,
      body: JSON.stringify({
        username: 'operator1',
        full_name: 'Operator Biasa',
        password: 'operator12345',
        role: 'user',
      }),
    });
    assert.equal(userCreateRes.status, 201);

    const admin2CreateRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: masterHeaders,
      body: JSON.stringify({
        username: 'admin2',
        full_name: 'Admin Kedua',
        password: 'admin212345',
        role: 'admin',
      }),
    });
    assert.equal(admin2CreateRes.status, 201);

    const opLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'operator1', password: 'operator12345' }),
    });
    const opCookies = typeof opLoginRes.headers.getSetCookie === 'function' ? opLoginRes.headers.getSetCookie() : [];
    const opCookie = buildCookieHeader(opCookies);
    const opCsrf = extractCookieValue(opCookies, 'wa_gw_csrf');

    // Operator cannot access prepare endpoint (403)
    const opPrepareRes = await postBackupPrepareMultipart(baseUrl, {
      headers: { Cookie: opCookie, 'X-CSRF-Token': opCsrf },
      fileBuffer: stateARawGzBuf,
      filename: 'stateA.db.gz',
    });
    assert.equal(opPrepareRes.status, 403);

    // Cookie admin WITHOUT X-CSRF-Token rejected (403)
    const noCsrfPrepareRes = await postBackupPrepareMultipart(baseUrl, {
      headers: { Cookie: adminCookie },
      fileBuffer: stateARawGzBuf,
      filename: 'stateA.db.gz',
    });
    assert.equal(noCsrfPrepareRes.status, 403);

    const noCsrfCommitRes = await fetch(`${baseUrl}/api/system/backups/import/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ prepare_token: 'abc', confirm_text: 'IMPORT' }),
    });
    assert.equal(noCsrfCommitRes.status, 403);

    // 3. Prepare rejections: fake magic bytes, corrupt gzip, wrong decrypt key, missing core table, newer schema, size limit
    const fakeSqlRes = await postBackupPrepareMultipart(baseUrl, {
      headers: masterUploadHeaders,
      fileBuffer: Buffer.from('FAKE-HEADER-NOT-SQLITE-AT-ALL', 'utf8'),
      filename: 'fake-extension.db',
    });
    assert.equal(fakeSqlRes.status, 400);

    const corruptGzBuf = Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x00]), Buffer.from('broken-gzip-stream')]);
    const corruptGzRes = await postBackupPrepareMultipart(baseUrl, {
      headers: masterUploadHeaders,
      fileBuffer: corruptGzBuf,
      filename: 'corrupt.db.gz',
    });
    assert.equal(corruptGzRes.status, 400);

    // Wrong decrypt key must fail cleanly with 400 and never leak secret key
    const wrongKeyRes = await postBackupPrepareMultipart(baseUrl, {
      headers: masterUploadHeaders,
      fileBuffer: stateAExternalEncBuf,
      filename: 'ext.db.gz.enc',
      decryptionKey: 'totally-wrong-secret-xyz',
    });
    assert.equal(wrongKeyRes.status, 400);
    const wrongKeyJson = await wrongKeyRes.json();
    assert.equal(wrongKeyJson.error.includes(externalKey), false);
    assert.equal(wrongKeyJson.error.includes('totally-wrong-secret-xyz'), false);

    // Build mutated plain SQLite copies for schema validation tests
    const plainStateABuf = zlib.gunzipSync(stateARawGzBuf);

    // Missing core table -> 400
    const missingTblPath = path.join(tmpDir, 'missing-tbl.db');
    fs.writeFileSync(missingTblPath, plainStateABuf);
    {
      const tmpSqlite = new Database(missingTblPath);
      tmpSqlite.pragma('foreign_keys = OFF');
      tmpSqlite.exec('DROP TABLE IF EXISTS session_contacts;');
      tmpSqlite.close();
    }
    const missingTblRes = await postBackupPrepareMultipart(baseUrl, {
      headers: masterUploadHeaders,
      fileBuffer: fs.readFileSync(missingTblPath),
      filename: 'missing-tbl.db',
    });
    assert.equal(missingTblRes.status, 400);

    // Newer unsupported schema version -> 400
    const newerSchemaPath = path.join(tmpDir, 'newer-schema.db');
    fs.writeFileSync(newerSchemaPath, plainStateABuf);
    {
      const tmpSqlite = new Database(newerSchemaPath);
      tmpSqlite
        .prepare("INSERT INTO schema_migrations (version, name, checksum) VALUES ('999', 'future_feature', 'deadbeef')")
        .run();
      tmpSqlite.close();
    }
    const newerSchemaRes = await postBackupPrepareMultipart(baseUrl, {
      headers: masterUploadHeaders,
      fileBuffer: fs.readFileSync(newerSchemaPath),
      filename: 'newer-schema.db',
    });
    assert.equal(newerSchemaRes.status, 400);

    // Max upload size enforcement -> 413 Payload Too Large
    process.env.MAX_BACKUP_IMPORT_BYTES = '1024';
    const oversizedRes = await postBackupPrepareMultipart(baseUrl, {
      headers: masterUploadHeaders,
      fileBuffer: stateARawGzBuf,
      filename: 'too-big.db.gz',
    });
    assert.equal(oversizedRes.status, 413);
    delete process.env.MAX_BACKUP_IMPORT_BYTES;

    // 4. Older compatible schema upgrade detection & cross-instance decryption key Prepare + Cancel
    const olderSchemaPath = path.join(tmpDir, 'older-schema-009.db');
    fs.writeFileSync(olderSchemaPath, plainStateABuf);
    {
      const tmpSqlite = new Database(olderSchemaPath);
      tmpSqlite.prepare("DELETE FROM schema_migrations WHERE version = '010'").run();
      tmpSqlite.close();
    }
    const olderPrepareRes = await postBackupPrepareMultipart(baseUrl, {
      headers: masterUploadHeaders,
      fileBuffer: fs.readFileSync(olderSchemaPath),
      filename: 'older-009.db',
    });
    assert.equal(olderPrepareRes.status, 200);
    const olderPreview = (await olderPrepareRes.json()).data;
    assert.equal(olderPreview.schema.candidateVersion, '009');
    assert.equal(olderPreview.schema.pendingMigrations.some((m) => m.version === '010'), true);
    // Cancel older token immediately & check staging deleted
    const cancelOlderRes = await fetch(`${baseUrl}/api/system/backups/import/${olderPreview.prepareToken}`, {
      method: 'DELETE',
      headers: masterUploadHeaders,
    });
    assert.equal(cancelOlderRes.status, 200);
    assert.equal(BackupService.prepareSessions.has(olderPreview.prepareToken), false);

    // Mutate active DB to State B (add extra session + contacts AFTER baseline backup)
    db.createSession({
      session_id: 's-state-b-temp',
      account_name: 'Akun Sementara State B',
      api_key: 'key-state-b',
      status: 'disconnected',
    });

    // Cross-instance encrypted Prepare succeeds with right decryption_key & accurate diff
    const extPrepRes = await postBackupPrepareMultipart(baseUrl, {
      headers: { Cookie: adminCookie, 'X-CSRF-Token': adminCsrf },
      fileBuffer: stateAExternalEncBuf,
      filename: 'ext-state-a.db.gz.enc',
      decryptionKey: externalKey,
    });
    assert.equal(extPrepRes.status, 200);
    const extPrepData = (await extPrepRes.json()).data;
    assert.equal(extPrepData.detectedFormat, 'db.gz.enc');
    assert.equal(extPrepData.integrity, 'ok');
    const sessDiff = extPrepData.comparison.find((c) => c.table === 'sessions');
    assert.equal(sessDiff.currentCount, 2);
    assert.equal(sessDiff.importCount, 1);
    assert.equal(sessDiff.delta, -1);

    // 5. Commit validation failures: wrong confirm_text (400), cross-admin user (403), 409 busy mutex, expiry (410)
    const badConfirmRes = await fetch(`${baseUrl}/api/system/backups/import/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminCsrf },
      body: JSON.stringify({ prepare_token: extPrepData.prepareToken, confirm_text: 'WRONG' }),
    });
    assert.equal(badConfirmRes.status, 400);

    // Admin2 tries to commit Admin1's prepare token -> 403 Forbidden
    const admin2LoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin2', password: 'admin212345' }),
    });
    const admin2Cookies = typeof admin2LoginRes.headers.getSetCookie === 'function' ? admin2LoginRes.headers.getSetCookie() : [];
    const crossUserCommitRes = await fetch(`${baseUrl}/api/system/backups/import/commit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: buildCookieHeader(admin2Cookies),
        'X-CSRF-Token': extractCookieValue(admin2Cookies, 'wa_gw_csrf'),
      },
      body: JSON.stringify({ prepare_token: extPrepData.prepareToken, confirm_text: 'IMPORT' }),
    });
    assert.equal(crossUserCommitRes.status, 403);

    // Global mutex 409 Conflict check
    BackupService.restoringPromise = Promise.resolve();
    const busyCommitRes = await fetch(`${baseUrl}/api/system/backups/import/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminCsrf },
      body: JSON.stringify({ prepare_token: extPrepData.prepareToken, confirm_text: 'IMPORT' }),
    });
    assert.equal(busyCommitRes.status, 409);
    BackupService.restoringPromise = null;

    // 6. Auto-Rollback verification if post-swap activation / migration fails
    BackupService._postSwapHook = async () => {
      throw new Error('Simulasi migrasi gagal pasca-swap');
    };
    const rollbackRes = await fetch(`${baseUrl}/api/system/backups/import/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminCsrf },
      body: JSON.stringify({ prepare_token: extPrepData.prepareToken, confirm_text: 'IMPORT' }),
    });
    BackupService._postSwapHook = null;
    assert.equal(rollbackRes.status, 400);
    const rollbackJson = await rollbackRes.json();
    assert.equal(rollbackJson.rollbackPerformed, true);
    assert.ok(rollbackJson.safetyBackupFilename);
    // Original State B session MUST remain intact after rollback
    assert.ok(db.getSessionById('s-state-b-temp'), 'Auto-rollback must preserve State B database');
    const rbAudits = db.queryAuditLogs({ page: 1, limit: 15 }).rows;
    assert.ok(rbAudits.some((a) => a.action === 'backup.import_rollback'), 'Audit must record backup.import_rollback');
    assert.ok(rbAudits.some((a) => a.action === 'backup.prepare'), 'Audit must record backup.prepare');

    // Token expiry test (short TTL -> 410 Gone & staging cleaned)
    process.env.BACKUP_IMPORT_PREPARE_TTL_MS = '120';
    const shortPrepRes = await postBackupPrepareMultipart(baseUrl, {
      headers: { Cookie: adminCookie, 'X-CSRF-Token': adminCsrf },
      fileBuffer: stateARawGzBuf,
      filename: 'short-ttl.db.gz',
    });
    assert.equal(shortPrepRes.status, 200);
    const shortToken = (await shortPrepRes.json()).data.prepareToken;
    const shortStagedDir = BackupService.prepareSessions.get(shortToken)?.stagedDir;
    delete process.env.BACKUP_IMPORT_PREPARE_TTL_MS;
    await new Promise((r) => setTimeout(r, 180));
    const expiredCommitRes = await fetch(`${baseUrl}/api/system/backups/import/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminCsrf },
      body: JSON.stringify({ prepare_token: shortToken, confirm_text: 'IMPORT' }),
    });
    assert.equal(expiredCommitRes.status, 410);
    assert.equal(fs.existsSync(shortStagedDir), false, 'Expired staging directory must be removed');

    // 7. Full Successful 2-Phase Import Commit -> restores State A cleanly & creates safety backup
    const okPrepRes = await postBackupPrepareMultipart(baseUrl, {
      headers: { Cookie: adminCookie, 'X-CSRF-Token': adminCsrf },
      fileBuffer: stateARawGzBuf,
      filename: 'stateA-final.db.gz',
    });
    assert.equal(okPrepRes.status, 200);
    const okPrepData = (await okPrepRes.json()).data;

    const okCommitRes = await fetch(`${baseUrl}/api/system/backups/import/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminCsrf },
      body: JSON.stringify({ prepare_token: okPrepData.prepareToken, confirm_text: 'IMPORT' }),
    });
    assert.equal(okCommitRes.status, 200);
    const commitData = (await okCommitRes.json()).data;
    assert.equal(commitData.importedFrom, 'stateA-final.db.gz');
    assert.ok(commitData.safetyBackup?.filename, 'Safety backup must be created');
    assert.ok(db.getSessionById('s-state-a'), 'State A session must be active after import');
    assert.equal(db.getSessionById('s-state-b-temp'), null, 'State B session must be replaced after import');
    const postAudits = db.queryAuditLogs({ page: 1, limit: 15 }).rows;
    assert.ok(postAudits.some((a) => a.action === 'backup.import_commit'), 'Audit must log backup.import_commit');

    // Verify safety backup is accessible inside newly imported DB history for 1-click rollback
    const histRes = await fetch(`${baseUrl}/api/system/backups?limit=15`, { headers: masterUploadHeaders });
    const histBackups = (await histRes.json()).data.backups;
    assert.ok(histBackups.some((b) => b.filename === commitData.safetyBackup.filename && b.trigger_type === 'pre_import'));

    // Also verify committing older compatible schema (009) upgrades automatically to latest (010)
    const compatPrepRes = await postBackupPrepareMultipart(baseUrl, {
      headers: masterUploadHeaders,
      fileBuffer: fs.readFileSync(olderSchemaPath),
      filename: 'older-009-commit.db',
    });
    assert.equal(compatPrepRes.status, 200);
    const compatPrep = (await compatPrepRes.json()).data;
    assert.equal(compatPrep.schema.pendingMigrations.some((m) => m.version === '010'), true);
    const compatCommitRes = await fetch(`${baseUrl}/api/system/backups/import/commit`, {
      method: 'POST',
      headers: masterHeaders,
      body: JSON.stringify({ prepare_token: compatPrep.prepareToken, confirm_text: 'IMPORT' }),
    });
    assert.equal(compatCommitRes.status, 200);
    const compatCommitData = (await compatCommitRes.json()).data;
    assert.equal(compatCommitData.schemaVersionAfter, '010');

    // 8. Browser UI E2E for 3-Step Import Wizard (Light + Dark mode & 44px touch targets)
    const exe = findChromeExecutable();
    let puppeteer = null;
    try {
      puppeteer = require('puppeteer-core');
    } catch {
      try {
        puppeteer = require('puppeteer');
      } catch {
        puppeteer = null;
      }
    }

    if (exe && puppeteer) {
      // Mutate active DB again so wizard preview visibly diffs before commit
      db.createSession({
        session_id: 's-before-ui-import',
        account_name: 'Sesi Sebelum UI Import',
        api_key: 'key-before-ui',
        status: 'disconnected',
      });
      const uiUploadPath = path.join(tmpDir, 'ui-import-state-a.db.gz');
      fs.writeFileSync(uiUploadPath, stateARawGzBuf);

      const browser = await puppeteer.launch({
        executablePath: exe,
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
      });
      try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1366, height: 900 });
        const consoleErrors = [];
        const pageErrors = [];
        page.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text());
        });
        page.on('pageerror', (err) => pageErrors.push(err.message));

        await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle2' });
        await page.type('#loginUsername', 'admin');
        await page.type('#loginPassword', 'admin12345');
        await Promise.all([
          page.click('#btnLoginSubmit'),
          page.waitForFunction(() => window.location.pathname === '/dashboard', { timeout: 8000 }),
        ]);

        // Open Sistem & Pengguna tab -> Pengaturan & Backup subtab
        await page.waitForSelector('#desktopNavList button[data-nav-view="sistem"]', { visible: true, timeout: 6000 });
        await page.click('#desktopNavList button[data-nav-view="sistem"]');
        await page.waitForSelector('#tabSistemSettings', { visible: true, timeout: 6000 });
        await page.click('#tabSistemSettings');
        await page.waitForSelector('#backupImportWizardPanel', { visible: true, timeout: 6000 });

        // Check >= 44px touch targets
        const heights = await page.evaluate(() => ({
          dropzone: document.getElementById('backupImportDropzone')?.getBoundingClientRect().height || 0,
          prepareBtn: document.getElementById('btnPrepareBackupImport')?.getBoundingClientRect().height || 0,
          formatSel: document.getElementById('backupFormatSelect')?.getBoundingClientRect().height || 0,
        }));
        assert.ok(heights.dropzone >= 44 && heights.prepareBtn >= 44 && heights.formatSel >= 44);

        // Step 1: Select file and run Prepare
        const fileInput = await page.$('#backupImportFileInput');
        await fileInput.uploadFile(uiUploadPath);
        await page.click('#btnPrepareBackupImport');
        await page.waitForFunction(
          () => !document.getElementById('backupImportStep2')?.classList.contains('hidden'),
          { timeout: 10000 }
        );

        const diffRowsText = await page.$eval('#backupImportComparisonBody', (el) => el.textContent || '');
        assert.match(diffRowsText, /sessions/);

        // Step 2: Confirm with IMPORT and Commit
        await page.type('#backupImportConfirmInput', 'IMPORT');
        await page.click('#btnCommitBackupImport');
        await page.waitForFunction(
          () => !document.getElementById('backupImportStep3')?.classList.contains('hidden'),
          { timeout: 10000 }
        );

        const safetyName = await page.$eval('#backupImportSafetyFilename', (el) => el.textContent || '');
        assert.match(safetyName, /pre_import/);
        assert.equal(db.getSessionById('s-before-ui-import'), null, 'UI Commit must restore State A database');

        // Step 3: 1-Click Safety Backup Rollback brings pre-import DB state right back
        await page.click('#btnRollbackSafetyBackup');
        await page.waitForSelector('.swal2-confirm', { visible: true, timeout: 6000 });
        await page.click('.swal2-confirm');
        await page.waitForFunction(
          () => !document.getElementById('backupImportStep1')?.classList.contains('hidden'),
          { timeout: 10000 }
        );
        assert.ok(db.getSessionById('s-before-ui-import'), '1-click Safety Backup rollback must restore pre-import state');

        // Also verify Dark Mode toggle renders cleanly without console/page errors
        await page.click('#btnThemeToggle');
        const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
        assert.equal(isDark, true);
        assert.deepEqual(pageErrors, []);
        assert.deepEqual(consoleErrors, []);
      } finally {
        await browser.close();
      }
    }
  } finally {
    BackupService._postSwapHook = null;
    BackupService.restoringPromise = null;
    BackupService.prepareSessions.clear();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    if (prevBackupDir === undefined) delete process.env.AUTO_BACKUP_DIR;
    else process.env.AUTO_BACKUP_DIR = prevBackupDir;
    if (prevMaxImport === undefined) delete process.env.MAX_BACKUP_IMPORT_BYTES;
    else process.env.MAX_BACKUP_IMPORT_BYTES = prevMaxImport;
    if (prevTtl === undefined) delete process.env.BACKUP_IMPORT_PREPARE_TTL_MS;
    else process.env.BACKUP_IMPORT_PREPARE_TTL_MS = prevTtl;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
