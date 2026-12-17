import { state } from './state.js';
import { showToast } from './ui.js';

let onUnauthorizedHandler = null;
let viewSignalProvider = null;
const responseCache = new Map();

export function registerOnUnauthorized(fn) {
  onUnauthorizedHandler = typeof fn === 'function' ? fn : null;
}

export function registerViewSignalProvider(fn) {
  viewSignalProvider = typeof fn === 'function' ? fn : null;
}

export function invalidateApiCache() {
  responseCache.clear();
}

const AUTH_EXEMPT_PREFIXES = ['/api/auth/login', '/api/auth/login-key', '/api/auth/status', '/api/auth/register'];

function readCookieValue(name) {
  try {
    const prefix = `${encodeURIComponent(name)}=`;
    for (const part of String(document.cookie || '').split(';')) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        return decodeURIComponent(trimmed.slice(prefix.length));
      }
    }
  } catch {}
  return '';
}

export async function apiFetch(url, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  const isGet = method === 'GET';
  if (!isGet) {
    responseCache.clear();
  }

  const cacheTtlMs = isGet && Number(options.cacheTtlMs) > 0 && !options.skipCache ? Number(options.cacheTtlMs) : 0;
  const cacheKey = cacheTtlMs > 0 ? `${state.authType || ''}:${state.apiKey || ''}:${url}` : '';
  if (cacheKey) {
    const cached = responseCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < cacheTtlMs) {
      return cached.data;
    }
  }

  const headers = { ...(options.headers || {}) };
  if (state.apiKey) headers['X-API-Key'] = state.apiKey;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !headers['X-CSRF-Token']) {
    const csrfToken = readCookieValue('wa_gw_csrf');
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
  }
  if (options.body && !(options.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 25000;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const externalSignal =
    options.signal || (isGet && !options.keepAliveOnViewSwitch ? viewSignalProvider?.() : null) || null;
  let timerId = null;

  if (controller) {
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    if (timeoutMs > 0) {
      timerId = setTimeout(() => controller.abort(new Error('REQUEST_TIMEOUT')), timeoutMs);
    }
  }

  let res;
  try {
    const fetchOpts = { ...options, headers, credentials: 'same-origin' };
    delete fetchOpts.timeoutMs;
    delete fetchOpts.skipAuthReset;
    delete fetchOpts.cacheTtlMs;
    delete fetchOpts.skipCache;
    delete fetchOpts.keepAliveOnViewSwitch;
    if (controller) fetchOpts.signal = controller.signal;
    res = await fetch(url, fetchOpts);
  } catch (err) {
    if (err?.name === 'AbortError') {
      if (controller?.signal?.reason?.message === 'REQUEST_TIMEOUT') {
        const timeoutErr = new Error('Permintaan ke server melebihi batas waktu (25 detik).');
        timeoutErr.status = 408;
        throw timeoutErr;
      }
      err.isAborted = true;
    }
    throw err;
  } finally {
    if (timerId) clearTimeout(timerId);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (
      res.status === 401 &&
      !options.skipAuthReset &&
      !AUTH_EXEMPT_PREFIXES.some((prefix) => String(url || '').startsWith(prefix))
    ) {
      onUnauthorizedHandler?.(data.error || 'Sesi login telah berakhir. Silakan masuk kembali.');
    }
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.code || null;
    err.retryAfter = res.headers.get('Retry-After') || null;
    err.details = data.details || null;
    err.data = data;
    throw err;
  }
  if (data && typeof data === 'object' && !Object.prototype.hasOwnProperty.call(data, '_httpStatus')) {
    Object.defineProperty(data, '_httpStatus', { value: res.status, enumerable: false, configurable: true });
  }
  if (cacheKey) {
    responseCache.set(cacheKey, { ts: Date.now(), data });
    if (responseCache.size > 50) {
      responseCache.delete(responseCache.keys().next().value);
    }
  }
  return data;
}

export function uploadAuthorizedFormData(url, formData, { onProgress = null, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.withCredentials = true;
    xhr.timeout = Math.max(5000, Number(timeoutMs) || 120000);

    if (state.apiKey) {
      xhr.setRequestHeader('X-API-Key', state.apiKey);
    }
    const csrfToken = readCookieValue('wa_gw_csrf');
    if (csrfToken) {
      xhr.setRequestHeader('X-CSRF-Token', csrfToken);
    }

    if (xhr.upload && typeof onProgress === 'function') {
      xhr.upload.addEventListener('progress', (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          const pct = Math.min(100, Math.max(0, Math.round((evt.loaded / evt.total) * 100)));
          onProgress(pct, evt.loaded, evt.total);
        }
      });
    }

    xhr.addEventListener('load', () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
        return;
      }
      if (xhr.status === 401) {
        onUnauthorizedHandler?.(data.error || 'Sesi login telah berakhir. Silakan masuk kembali.');
      }
      const err = new Error(data.error || `HTTP ${xhr.status}`);
      err.status = xhr.status;
      err.data = data;
      reject(err);
    });

    xhr.addEventListener('error', () => {
      const err = new Error('Koneksi jaringan terputus saat mengunggah berkas');
      err.status = 0;
      reject(err);
    });

    xhr.addEventListener('timeout', () => {
      const err = new Error('Unggahan berkas melebihi batas waktu server');
      err.status = 408;
      reject(err);
    });

    xhr.send(formData);
  });
}

export async function downloadAuthorizedFile(url, defaultFilename) {
  let status = 0;
  try {
    const res = await fetch(url, {
      headers: state.apiKey ? { 'X-API-Key': state.apiKey } : {},
      credentials: 'same-origin',
    });
    status = res.status;
    if (!res.ok) {
      let serverMsg = '';
      try {
        const ct = res.headers.get('content-type') || '';
        if (ct.includes('application/json')) {
          const payload = await res.json();
          serverMsg = String(payload?.error || payload?.message || '').trim();
        }
      } catch {
        serverMsg = '';
      }
      const errMsg =
        serverMsg ||
        (res.status === 404 || res.status === 410
          ? 'File sudah kedaluwarsa atau dihapus dari server (404)'
          : `HTTP ${res.status}`);
      throw new Error(errMsg);
    }
    const disp = res.headers.get('Content-Disposition') || '';
    const utf8Match = disp.match(/filename\*=UTF-8''([^;\r\n]+)/i);
    let filename = '';
    if (utf8Match?.[1]) {
      try {
        filename = decodeURIComponent(utf8Match[1]);
      } catch {
        filename = '';
      }
    }
    if (!filename) {
      const asciiMatch = disp.match(/filename="?([^";\r\n]+)"?/i);
      filename = asciiMatch?.[1] || defaultFilename;
    }
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(objUrl);
    return { ok: true, status };
  } catch (err) {
    showToast(`Gagal mengunduh file: ${err.message}`, 'error');
    return { ok: false, status, error: err.message };
  }
}

export async function copyToClipboard(text, label) {
  const val = String(text || '');
  try {
    await navigator.clipboard.writeText(val);
    showToast(`${label} disalin ke clipboard`, 'success');
  } catch {
    const temp = document.createElement('textarea');
    temp.value = val;
    temp.setAttribute('readonly', '');
    temp.style.position = 'absolute';
    temp.style.left = '-9999px';
    document.body.appendChild(temp);
    temp.select();
    const copied = document.execCommand('copy');
    temp.remove();
    showToast(copied ? `${label} disalin` : `${label}: ${val}`, copied ? 'success' : 'info');
  }
}
