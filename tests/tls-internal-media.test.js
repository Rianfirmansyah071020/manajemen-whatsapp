const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const tls = require('tls');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'tls-test-master-key';
process.env.AUTH_TOKEN_SECRET = 'tls-test-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const SessionManager = require('../src/services/SessionManager');
const WebhookService = require('../src/services/WebhookService');
const { loginLimiter } = require('../src/controllers/authController');
const { createApp } = require('../src/app');

// Minimal pure-Node ASN.1 DER builder for self-signed X.509 v3 certificate (no openssl binary required).
function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let v = len;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
}

function derSequence(items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items) {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(numOrBuf) {
  let buf = Buffer.isBuffer(numOrBuf) ? numOrBuf : Buffer.from([numOrBuf]);
  if (buf.length === 0) buf = Buffer.from([0]);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);
  return derTag(0x02, buf);
}

function derOid(parts) {
  const bytes = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    const encoded = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    bytes.push(...encoded);
  }
  return derTag(0x06, Buffer.from(bytes));
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), buf]));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const yy = String(date.getUTCFullYear()).slice(-2);
  const str = `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(
    date.getUTCMinutes()
  )}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(str, 'ascii'));
}

function createSelfSignedCert(commonName = '127.0.0.1') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'der' },
  });

  // sha256WithRSAEncryption (1.2.840.113549.1.1.11) + NULL
  const sigAlg = derSequence([derOid([1, 2, 840, 113549, 1, 1, 11]), Buffer.from([0x05, 0x00])]);
  const rdnName = derSequence([
    derSet([derSequence([derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from(commonName, 'utf8'))])]),
  ]);

  const now = new Date();
  const notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const notAfter = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

  // BasicConstraints CA=TRUE (OID 2.5.29.19), SubjectAltName (OID 2.5.29.17): DNS:localhost, IP:127.0.0.1
  const basicConstraintsExt = derSequence([
    derOid([2, 5, 29, 19]),
    Buffer.from([0x01, 0x01, 0xff]), // critical = TRUE
    derTag(0x04, derSequence([Buffer.from([0x01, 0x01, 0xff])])),
  ]);
  const sanExt = derSequence([
    derOid([2, 5, 29, 17]),
    derTag(
      0x04,
      derSequence([
        derTag(0x82, Buffer.from('localhost', 'ascii')),
        derTag(0x87, Buffer.from([127, 0, 0, 1])),
      ])
    ),
  ]);

  const tbs = derSequence([
    derTag(0xa0, derInt(2)), // v3
    derInt(crypto.randomBytes(8)),
    sigAlg,
    rdnName,
    derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]),
    rdnName,
    publicKey,
    derTag(0xa3, derSequence([basicConstraintsExt, sanExt])),
  ]);

  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = derSequence([tbs, sigAlg, derBitString(signature)]);
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  return { keyPem: privateKey, certPem };
}

test('SIMRS HTTP->HTTPS redirect TLS verification, System/Custom CA trust, scoped LAN allowlist, and clear diagnostics', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-tls-media-'));
  const certPath = path.join(tmpDir, 'internal-simrs-ca.pem');
  const dbPath = path.join(tmpDir, 'tls-test.db');
  const mediaDir = path.join(tmpDir, 'media');
  const pdfPayload = Buffer.from('%PDF-1.4\n%RSUD-SIMRS-TEST\n', 'utf8');

  const { keyPem, certPem } = createSelfSignedCert('127.0.0.1');
  fs.writeFileSync(certPath, certPem, 'utf8');
  assert.ok(new crypto.X509Certificate(certPem));

  const envBackup = {
    BLOCK_PRIVATE_WEBHOOKS: process.env.BLOCK_PRIVATE_WEBHOOKS,
    TRUST_SYSTEM_CA: process.env.TRUST_SYSTEM_CA,
    CUSTOM_CA_CERT_PATH: process.env.CUSTOM_CA_CERT_PATH,
    ALLOW_INSECURE_TLS_HOSTS: process.env.ALLOW_INSECURE_TLS_HOSTS,
    ALLOW_INSECURE_INTERNAL_TLS: process.env.ALLOW_INSECURE_INTERNAL_TLS,
    MEDIA_STORAGE_PATH: process.env.MEDIA_STORAGE_PATH,
  };

  process.env.BLOCK_PRIVATE_WEBHOOKS = 'false';
  process.env.MEDIA_STORAGE_PATH = mediaDir;
  delete process.env.CUSTOM_CA_CERT_PATH;
  delete process.env.ALLOW_INSECURE_TLS_HOSTS;
  delete process.env.ALLOW_INSECURE_INTERNAL_TLS;
  delete process.env.TRUST_SYSTEM_CA;

  const httpsServer = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
    if (req.url === '/dokumen/surat-sakit.pdf') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': String(pdfPayload.length),
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(pdfPayload);
      }
      return;
    }
    if (req.url === '/dokumen/apigility-accept-check.pdf') {
      if (!req.headers.accept) {
        res.writeHead(406, { 'Content-Type': 'application/problem+json' });
        res.end(JSON.stringify({ status: 406, title: 'Not Acceptable' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': String(pdfPayload.length),
      });
      res.end(req.method === 'HEAD' ? undefined : pdfPayload);
      return;
    }
    if (req.url === '/dokumen/html-redirect-page') {
      const htmlBuf = Buffer.from('<!DOCTYPE html><html><body>API RS</body></html>', 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(htmlBuf.length),
      });
      res.end(req.method === 'HEAD' ? undefined : htmlBuf);
      return;
    }
    if (req.url === '/dokumen/html-masquerade.pdf') {
      const htmlBuf = Buffer.from('<!doctype html><html><body>Redirect Login</body></html>', 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(htmlBuf.length),
      });
      res.end(req.method === 'HEAD' ? undefined : htmlBuf);
      return;
    }
    if (req.url === '/webservice/index.php') {
      const htmlBuf = Buffer.from('<!DOCTYPE html><html><head><title>API RSUD PROF H MUHAMMAD YAMIN SH</title></head></html>', 'utf8');
      res.writeHead(404, {
        'Content-Type': 'text/html; charset=UTF-8',
        'Content-Length': String(htmlBuf.length),
      });
      res.end(req.method === 'HEAD' ? undefined : htmlBuf);
      return;
    }
    if (req.url === '/webservice/notifikasi-wa/dokumen/unduh/valid-token/Surat_Sakit.pdf') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': String(pdfPayload.length),
      });
      res.end(req.method === 'HEAD' ? undefined : pdfPayload);
      return;
    }
    if (req.url === '/webservice/notifikasi-wa/dokumen/unduh/expired-token/Surat_Sakit.pdf') {
      const jsonErr = Buffer.from(JSON.stringify({ status: 404, success: false, detail: 'Token tidak berlaku' }), 'utf8');
      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(jsonErr.length),
      });
      res.end(req.method === 'HEAD' ? undefined : jsonErr);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
  const httpsPort = httpsServer.address().port;
  const httpsUrl = `https://127.0.0.1:${httpsPort}/dokumen/surat-sakit.pdf`;
  const httpsOrigin = `https://127.0.0.1:${httpsPort}`;

  const httpRedirectServer = http.createServer((req, res) => {
    if (String(req.url || '').startsWith('/webservice/notifikasi-wa/dokumen/unduh/valid-token') ||
        String(req.url || '').startsWith('/webservice/notifikasi-wa/dokumen/unduh/expired-token')) {
      res.writeHead(301, { Location: `https://127.0.0.1:${httpsPort}/webservice/index.php` });
      res.end();
      return;
    }
    res.writeHead(302, { Location: httpsUrl });
    res.end();
  });
  await new Promise((resolve) => httpRedirectServer.listen(0, '127.0.0.1', resolve));
  const httpPort = httpRedirectServer.address().port;
  const httpUrl = `http://127.0.0.1:${httpPort}/webservice/notifikasi-wa/dokumen/unduh/abc123/Surat%20Sakit.pdf`;

  loginLimiter.attempts.clear();
  const { server: appServer } = createApp({ dbPath });
  await new Promise((resolve) => appServer.listen(0, '127.0.0.1', resolve));
  const appBaseUrl = `http://127.0.0.1:${appServer.address().port}`;
  const adminHeaders = { 'X-API-Key': 'tls-test-master-key', 'Content-Type': 'application/json' };

  try {
    // 1. Verify Node 24 System CA context helper toggle
    if (typeof tls.getCACertificates === 'function') {
      const sysCtx = WebhookService._getTlsTrustContext();
      assert.ok(sysCtx && sysCtx.secureContext, 'TRUST_SYSTEM_CA defaults to true on Node 24+');
    }
    process.env.TRUST_SYSTEM_CA = 'false';
    assert.equal(WebhookService._getTlsTrustContext(), null);
    delete process.env.TRUST_SYSTEM_CA;

    // 2. Default strict TLS rejects untrusted self-signed redirect target with clear non-retryable diagnostic
    await assert.rejects(
      () => WebhookService._fetchBufferWithSsrfGuard(httpUrl),
      (err) => {
        assert.equal(err.nonRetryable, true);
        assert.equal(WebhookService.isTlsCertificateError(err), true);
        assert.match(err.message, /Verifikasi sertifikat SSL\/TLS gagal/i);
        assert.ok(err.message.includes(httpsOrigin), `Expected failing HTTPS origin ${httpsOrigin} in: ${err.message}`);
        return true;
      }
    );

    // 3. CUSTOM_CA_CERT_PATH trusts the internal CA bundle while preserving strict TLS verification
    process.env.CUSTOM_CA_CERT_PATH = certPath;
    const fetchedWithCa = await WebhookService._fetchBufferWithSsrfGuard(httpUrl);
    assert.equal(fetchedWithCa.mimetype, 'application/pdf');
    assert.equal(fetchedWithCa.url, httpsUrl);
    assert.deepEqual(fetchedWithCa.buffer, pdfPayload);

    const builtMedia = await SessionManager._buildMessageMedia({
      mediaUrl: httpUrl,
      filename: 'Surat Sakit.pdf',
    });
    assert.equal(builtMedia.mimetype, 'application/pdf');
    assert.equal(Buffer.from(builtMedia.data, 'base64').toString('utf8'), pdfPayload.toString('utf8'));
    delete process.env.CUSTOM_CA_CERT_PATH;

    // 4. ALLOW_INSECURE_TLS_HOSTS allows specific verified private LAN IP/host
    process.env.ALLOW_INSECURE_TLS_HOSTS = '127.0.0.1';
    const fetchedWithAllowHost = await WebhookService._fetchBufferWithSsrfGuard(httpUrl);
    assert.deepEqual(fetchedWithAllowHost.buffer, pdfPayload);
    delete process.env.ALLOW_INSECURE_TLS_HOSTS;

    // 5. ALLOW_INSECURE_INTERNAL_TLS=true allows verified RFC1918/private LAN IPs only
    process.env.ALLOW_INSECURE_INTERNAL_TLS = 'true';
    const fetchedWithInternalOptIn = await WebhookService._fetchBufferWithSsrfGuard(httpUrl);
    assert.deepEqual(fetchedWithInternalOptIn.buffer, pdfPayload);

    // 6. Security boundary: public IPs and link-local metadata IPs MUST NEVER bypass TLS verification
    process.env.ALLOW_INSECURE_TLS_HOSTS = '8.8.8.8,169.254.169.254,192.168.25.16';
    assert.equal(
      WebhookService._isInsecureTlsAllowedForTarget(new URL('https://8.8.8.8/test.pdf'), { address: '8.8.8.8', family: 4 }),
      false
    );
    assert.equal(
      WebhookService._isInsecureTlsAllowedForTarget(
        new URL('https://169.254.169.254/latest/meta-data'),
        { address: '169.254.169.254', family: 4 }
      ),
      false
    );
    assert.equal(
      WebhookService._isInsecureTlsAllowedForTarget(
        new URL('https://192.168.25.16/webservice/doc.pdf'),
        { address: '192.168.25.16', family: 4 }
      ),
      true
    );

    process.env.ALLOW_INSECURE_INTERNAL_TLS = 'false';
    process.env.ALLOW_INSECURE_TLS_HOSTS = '192.168.25.16';
    assert.equal(
      WebhookService._isInsecureTlsAllowedForTarget(
        new URL('https://simrs.rsud.local/doc.pdf'),
        { address: '192.168.25.16', family: 4 }
      ),
      true,
      'Host resolving to allowlisted private IP should match targetIp securely'
    );
    assert.equal(
      WebhookService._isInsecureTlsAllowedForTarget(
        new URL('https://192.168.25.99/doc.pdf'),
        { address: '192.168.25.99', family: 4 }
      ),
      false
    );

    // 7. probeMediaUrl endpoint returns clear TLS diagnostic on failure and reachable=true once trusted
    delete process.env.ALLOW_INSECURE_TLS_HOSTS;
    delete process.env.ALLOW_INSECURE_INTERNAL_TLS;
    const probeFailResp = await fetch(`${appBaseUrl}/api/messages/probe-media-url`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ url: httpUrl }),
    });
    const probeFailJson = await probeFailResp.json();
    assert.equal(probeFailResp.status, 200);
    assert.equal(probeFailJson.success, true);
    assert.equal(probeFailJson.data.reachable, false);
    assert.equal(probeFailJson.data.finalUrl, httpsUrl);
    assert.match(probeFailJson.data.error || '', /SSL\/TLS/i);

    process.env.ALLOW_INSECURE_TLS_HOSTS = '127.0.0.1';
    const probeOkResp = await fetch(`${appBaseUrl}/api/messages/probe-media-url`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ url: httpUrl }),
    });
    const probeOkJson = await probeOkResp.json();
    assert.equal(probeOkResp.status, 200);
    assert.equal(probeOkJson.data.reachable, true);
    assert.equal(probeOkJson.data.finalUrl, httpsUrl);
    assert.equal(probeOkJson.data.contentType, 'application/pdf');
    assert.equal(probeOkJson.data.mediaKind, 'document');

    // 8. Default Accept: */* prevents HTTP 406 Not Acceptable on Apigility/SIMGOS endpoints
    const acceptCheckUrl = `https://127.0.0.1:${httpsPort}/dokumen/apigility-accept-check.pdf`;
    const fetchedAcceptCheck = await WebhookService._fetchBufferWithSsrfGuard(acceptCheckUrl);
    assert.deepEqual(fetchedAcceptCheck.buffer, pdfPayload);
    const probeAcceptResp = await fetch(`${appBaseUrl}/api/messages/probe-media-url`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ url: acceptCheckUrl }),
    });
    const probeAcceptJson = await probeAcceptResp.json();
    assert.equal(probeAcceptJson.data.reachable, true);
    assert.equal(probeAcceptJson.data.status, 200);

    // 9. HTML responses / HTML disguised as PDF are rejected with nonRetryable diagnostic
    await assert.rejects(
      () =>
        SessionManager._buildMessageMedia({
          mediaUrl: `https://127.0.0.1:${httpsPort}/dokumen/html-redirect-page`,
          filename: 'Surat_Sakit.pdf',
        }),
      (err) => {
        assert.equal(err.nonRetryable, true);
        assert.match(err.message, /text\/html/i);
        return true;
      }
    );
    await assert.rejects(
      () =>
        SessionManager._buildMessageMedia({
          mediaUrl: `https://127.0.0.1:${httpsPort}/dokumen/html-masquerade.pdf`,
          filename: 'Surat_Sakit.pdf',
        }),
      (err) => {
        assert.equal(err.nonRetryable, true);
        assert.match(err.message, /HTML|eksekutabel|tidak valid/i);
        return true;
      }
    );

    // 10. DB settings allow_insecure_tls_hosts validation & live runtime effect without env restart
    delete process.env.ALLOW_INSECURE_TLS_HOSTS;
    const rejectPublicPut = await fetch(`${appBaseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ allow_insecure_tls_hosts: '8.8.8.8,192.168.25.16' }),
    });
    assert.equal(rejectPublicPut.status, 400);

    const rejectWildcardPut = await fetch(`${appBaseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ allow_insecure_tls_hosts: '*.rs.internal' }),
    });
    assert.equal(rejectWildcardPut.status, 400);

    const validPut = await fetch(`${appBaseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        allow_insecure_tls_hosts: '127.0.0.1, 192.168.25.16',
        allow_insecure_internal_tls: false,
      }),
    });
    assert.equal(validPut.status, 200);
    const validPutJson = await validPut.json();
    assert.equal(validPutJson.data.allow_insecure_tls_hosts, '127.0.0.1,192.168.25.16');

    const fetchedViaDbSetting = await WebhookService._fetchBufferWithSsrfGuard(httpUrl);
    assert.deepEqual(fetchedViaDbSetting.buffer, pdfPayload);

    const indexHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    const systemJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'system.js'), 'utf8');
    assert.ok(indexHtml.includes('id="setAllowInsecureTlsHosts"'));
    assert.ok(indexHtml.includes('id="setAllowInsecureInternalTls"'));
    assert.ok(systemJs.includes('allow_insecure_tls_hosts'));
    assert.ok(systemJs.includes('allow_insecure_internal_tls'));

    // 11. Same-host private LAN HTTP->HTTPS path recovery & server JSON error detail diagnostics
    const brokenRedirectValidUrl = `http://127.0.0.1:${httpPort}/webservice/notifikasi-wa/dokumen/unduh/valid-token/Surat_Sakit.pdf`;
    const brokenRedirectExpiredUrl = `http://127.0.0.1:${httpPort}/webservice/notifikasi-wa/dokumen/unduh/expired-token/Surat_Sakit.pdf`;

    const recoveredFetch = await WebhookService._fetchBufferWithSsrfGuard(brokenRedirectValidUrl);
    assert.deepEqual(recoveredFetch.buffer, pdfPayload);
    assert.equal(recoveredFetch.mimetype, 'application/pdf');
    assert.equal(
      recoveredFetch.url,
      `https://127.0.0.1:${httpsPort}/webservice/notifikasi-wa/dokumen/unduh/valid-token/Surat_Sakit.pdf`
    );

    await assert.rejects(
      () => WebhookService._fetchBufferWithSsrfGuard(brokenRedirectExpiredUrl),
      (err) => {
        assert.equal(err.nonRetryable, true);
        assert.match(err.message, /HTTP 404: Token tidak berlaku/);
        return true;
      }
    );

    const probeRecoveredResp = await fetch(`${appBaseUrl}/api/messages/probe-media-url`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ url: brokenRedirectValidUrl }),
    });
    const probeRecoveredJson = await probeRecoveredResp.json();
    assert.equal(probeRecoveredJson.data.reachable, true);
    assert.equal(probeRecoveredJson.data.recoveredFromHttpRedirect, true);
    assert.equal(probeRecoveredJson.data.status, 200);
    assert.equal(probeRecoveredJson.data.contentType, 'application/pdf');

    const probeExpiredResp = await fetch(`${appBaseUrl}/api/messages/probe-media-url`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ url: brokenRedirectExpiredUrl }),
    });
    const probeExpiredJson = await probeExpiredResp.json();
    assert.equal(probeExpiredJson.data.reachable, false);
    assert.equal(probeExpiredJson.data.status, 404);
    assert.equal(probeExpiredJson.data.redirectedFromHttpPathLoss, true);
    assert.match(probeExpiredJson.data.error || '', /Token tidak berlaku/);

    // Security check: never attempt path recovery on non-private/public IPs
    assert.equal(
      WebhookService._buildHttpsPathRecoveryUrl(
        'http://8.8.8.8/webservice/notifikasi-wa/dokumen/unduh/abc/doc.pdf',
        'https://8.8.8.8/webservice/index.php',
        { address: '8.8.8.8', family: 4 }
      ),
      null
    );

    // 12. Interactive TLS hosts manager endpoints (/api/system/tls-hosts & /probe) + UI contracts
    process.env.ALLOW_INSECURE_TLS_HOSTS = '192.168.25.20';
    const overviewResp = await fetch(`${appBaseUrl}/api/system/tls-hosts`, { headers: adminHeaders });
    assert.equal(overviewResp.status, 200);
    const overviewJson = await overviewResp.json();
    assert.deepEqual(overviewJson.data.envHosts, ['192.168.25.20']);
    assert.deepEqual(overviewJson.data.dbHosts, ['127.0.0.1', '192.168.25.16']);
    assert.ok(overviewJson.data.effectiveHosts.includes('192.168.25.20'));
    assert.ok(overviewJson.data.effectiveHosts.includes('192.168.25.16'));

    delete process.env.CUSTOM_CA_CERT_PATH;
    const probeUntrustedResp = await fetch(`${appBaseUrl}/api/system/tls-hosts/probe`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ host: `127.0.0.1:${httpsPort}` }),
    });
    assert.equal(probeUntrustedResp.status, 200);
    const probeUntrustedJson = await probeUntrustedResp.json();
    assert.equal(probeUntrustedJson.data.reachable, true);
    assert.equal(probeUntrustedJson.data.trustedByCa, false);
    assert.ok(probeUntrustedJson.data.errorCode);
    assert.ok(probeUntrustedJson.data.subject);

    process.env.CUSTOM_CA_CERT_PATH = certPath;
    const probeTrustedResp = await fetch(`${appBaseUrl}/api/system/tls-hosts/probe`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ host: `127.0.0.1:${httpsPort}` }),
    });
    assert.equal(probeTrustedResp.status, 200);
    const probeTrustedJson = await probeTrustedResp.json();
    assert.equal(probeTrustedJson.data.reachable, true);
    assert.equal(probeTrustedJson.data.trustedByCa, true);
    assert.equal(probeTrustedJson.data.errorCode, null);

    for (const badHost of ['8.8.8.8', '169.254.169.254', '*.rs.internal']) {
      const rejProbe = await fetch(`${appBaseUrl}/api/system/tls-hosts/probe`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ host: badHost }),
      });
      assert.equal(rejProbe.status, 400, `probe should reject ${badHost}`);
    }

    const updatedHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    const updatedSysJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'system.js'), 'utf8');
    for (const reqId of ['tlsHostAddInput', 'btnAddTlsHost', 'btnProbeTlsHost', 'tlsHostsList', 'tlsProbeResultBox', 'tlsTrustStatusSummary']) {
      assert.ok(updatedHtml.includes(`id="${reqId}"`), `Missing #${reqId} in public/index.html`);
    }
    assert.ok(updatedSysJs.includes('/api/system/tls-hosts'));
    assert.ok(updatedSysJs.includes('/api/system/tls-hosts/probe'));
  } finally {
    await new Promise((resolve) => appServer.close(resolve));
    await new Promise((resolve) => httpRedirectServer.close(resolve));
    await new Promise((resolve) => httpsServer.close(resolve));
    db.closeDb();

    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
