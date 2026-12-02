const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'startup-test-master-key';
process.env.AUTH_TOKEN_SECRET = 'startup-test-jwt-secret';

const db = require('../src/config/db');
const QueueService = require('../src/services/QueueService');
const { startServer } = require('../src/app');

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-startup-test-'));
  return {
    dir,
    dbPath: path.join(dir, 'startup.db'),
  };
}

test('startServer rejects invalid PORT before opening database or server', async () => {
  const { dir, dbPath } = makeTempDb();
  try {
    for (const badPort of ['not-a-port', -1, 65536, 3.14]) {
      await assert.rejects(
        () => startServer({ port: badPort, dbPath, handleSignals: false }),
        (err) => err && err.code === 'ERR_INVALID_PORT'
      );
    }
  } finally {
    db.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startServer rejects cleanly with EADDRINUSE and closes SQLite when port is busy', async () => {
  const { dir, dbPath } = makeTempDb();
  const blocker = http.createServer((req, res) => res.end('busy'));
  await new Promise((resolve) => blocker.listen(0, resolve));
  const { port } = blocker.address();

  try {
    await assert.rejects(
      () => startServer({ port, dbPath, handleSignals: false }),
      (err) => err && err.code === 'EADDRINUSE' && err.message.includes(String(port))
    );
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('node src/app.js exits cleanly with code 1 when port is already in use', async () => {
  const { dir, dbPath } = makeTempDb();
  const blocker = http.createServer((req, res) => res.end('busy'));
  await new Promise((resolve) => blocker.listen(0, resolve));
  const { port } = blocker.address();

  try {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'app.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
          ...process.env,
          PORT: String(port),
          SQLITE_DB_PATH: dbPath,
          REDIS_ENABLED: 'false',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });

    assert.equal(result.code, 1);
    assert.match(result.stderr, new RegExp(`Port ${port} sudah digunakan`));
    assert.equal(result.stderr.includes("Unhandled 'error' event"), false);
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startServer starts and serves /api/health on an available port', async () => {
  const { dir, dbPath } = makeTempDb();
  const server = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    handleSignals: false,
  });

  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.status, 'ok');
  } finally {
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
