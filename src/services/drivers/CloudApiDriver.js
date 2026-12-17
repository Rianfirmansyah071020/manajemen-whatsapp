'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WaTransportAdapter } = require('./WaTransportAdapter');
const mediaStore = require('../../utils/mediaStore');

function normalizeDigits(raw) {
  let digits = String(raw || '').replace(/[^\d]/g, '');
  if (digits.startsWith('0')) {
    digits = `62${digits.slice(1)}`;
  }
  return digits;
}

function inferCloudMediaKind(mimetype = '') {
  const mime = String(mimetype || '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'document';
}

function mapCloudAckStatus(status) {
  const clean = String(status || '').trim().toLowerCase();
  if (clean === 'sent') return 'sent';
  if (clean === 'delivered') return 'delivered';
  if (clean === 'read') return 'read';
  if (clean === 'failed') return 'failed';
  return clean || 'sent';
}

class CloudApiDriver extends WaTransportAdapter {
  constructor() {
    super('cloud_api');
    this.fetchImpl = null;
  }

  _fetch(url, options) {
    const fn = this.fetchImpl || globalThis.fetch;
    return fn(url, options);
  }

  getGraphBaseUrl(driverConfig = {}) {
    const base = String(process.env.META_GRAPH_API_BASE || 'https://graph.facebook.com').replace(/\/+$/, '');
    const version = String(
      driverConfig.cloudGraphVersion || process.env.META_GRAPH_API_VERSION || 'v21.0'
    ).trim();
    return `${base}/${version}`;
  }

  async _uploadMediaBuffer(baseUrl, phoneNumberId, accessToken, buffer, mimetype, filename) {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mimetype || 'application/octet-stream');
    form.append('file', new Blob([buffer], { type: mimetype || 'application/octet-stream' }), filename || 'attachment');

    const res = await this._fetch(`${baseUrl}/${encodeURIComponent(phoneNumberId)}/media`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      body: form,
      signal: AbortSignal.timeout(25000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.id) {
      const err = new Error(data?.error?.message || `Cloud API media upload gagal (${res.status})`);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        err.nonRetryable = true;
      }
      throw err;
    }
    return String(data.id);
  }

  async _buildMediaObject(baseUrl, phoneNumberId, accessToken, spec, caption) {
    const rawUrl = spec.mediaUrl || (spec.url && !String(spec.url).startsWith('local://') ? spec.url : null);
    const localRef = spec.mediaRef || (spec.url && String(spec.url).startsWith('local://') ? spec.url : null) || spec.mediaPath;
    const rawBase64 = spec.mediaBase64 || spec.base64;

    let buffer = null;
    let resolvedFilename = spec.filename || 'file';
    let mimetype = spec.mimetype || '';

    if (rawUrl && /^https?:\/\//i.test(String(rawUrl).trim())) {
      const cleanUrl = String(rawUrl).trim();
      const extractedName = mediaStore.extractFilenameFromUrl(cleanUrl);
      const effectiveFilename = spec.filename || extractedName || '';
      const effectiveMime =
        (mimetype && mimetype !== 'application/octet-stream' ? mimetype : '') ||
        mediaStore.inferMimeFromFilename(effectiveFilename || cleanUrl, '') ||
        mimetype;
      const mediaType = inferCloudMediaKind(effectiveMime);
      const bodyObj = { link: cleanUrl };
      if (caption && mediaType !== 'audio') bodyObj.caption = String(caption);
      if (mediaType === 'document' && effectiveFilename) bodyObj.filename = String(effectiveFilename);
      return { mediaType, bodyObj };
    }

    if (localRef) {
      const resolvedPath =
        mediaStore.resolveLocalMediaPath(localRef) ||
        (spec.mediaPath && fs.existsSync(path.resolve(spec.mediaPath)) ? path.resolve(spec.mediaPath) : null);
      if (!resolvedPath || !fs.existsSync(resolvedPath)) {
        const err = new Error('File media Cloud API tidak ditemukan di disk');
        err.nonRetryable = true;
        throw err;
      }
      buffer = await fs.promises.readFile(resolvedPath);
      if (!spec.filename) resolvedFilename = path.basename(resolvedPath);
      if (!mimetype) {
        mimetype = mediaStore.inferMimeFromFilename(resolvedFilename || resolvedPath, 'application/octet-stream');
      }
    } else if (rawBase64) {
      const rawStr = String(rawBase64).trim();
      if (!mimetype) {
        const uriMatch = rawStr.match(/^data:([^;,]+);base64,/i);
        if (uriMatch?.[1]) mimetype = uriMatch[1];
      }
      const cleanB64 = rawStr.replace(/^data:[^;]+;base64,/i, '');
      buffer = Buffer.from(cleanB64, 'base64');
      if (!mimetype) {
        mimetype = mediaStore.inferMimeFromFilename(resolvedFilename, 'application/octet-stream');
      }
    } else {
      const err = new Error('Lampiran media Cloud API kosong');
      err.nonRetryable = true;
      throw err;
    }

    const effectiveMime = mimetype || 'application/octet-stream';
    const mediaType = inferCloudMediaKind(effectiveMime);
    const bodyObj = {};
    bodyObj.id = await this._uploadMediaBuffer(
      baseUrl,
      phoneNumberId,
      accessToken,
      buffer,
      effectiveMime,
      resolvedFilename
    );
    if (caption && mediaType !== 'audio') {
      bodyObj.caption = String(caption);
    }
    if (mediaType === 'document' && resolvedFilename) {
      bodyObj.filename = String(resolvedFilename);
    }
    return { mediaType, bodyObj };
  }

  async _postMessage(baseUrl, phoneNumberId, accessToken, requestBody) {
    const res = await this._fetch(`${baseUrl}/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(20000),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const errMsg = data?.error?.message || `Meta Cloud API HTTP ${res.status}`;
      const err = new Error(errMsg);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        err.nonRetryable = true;
      }
      throw err;
    }
    return data?.messages?.[0]?.id ? String(data.messages[0].id) : null;
  }

  async sendMessage(sessionRecord, payload = {}, mediaSpecs = []) {
    const cfg = sessionRecord?.driver_config || {};
    const phoneNumberId = String(cfg.cloudPhoneNumberId || '').trim();
    const accessToken = String(cfg.cloudAccessToken || '').trim();

    if (!phoneNumberId || !accessToken) {
      const err = new Error('Kredensial Cloud API (cloudPhoneNumberId / cloudAccessToken) belum dikonfigurasi');
      err.nonRetryable = true;
      throw err;
    }

    const rawTo = String(payload.to || '').trim();
    if (!rawTo) {
      const err = new Error('Target nomor tujuan kosong');
      err.nonRetryable = true;
      throw err;
    }
    if (rawTo.endsWith('@g.us') || rawTo.endsWith('@lid')) {
      const err = new Error('Meta WhatsApp Cloud API tidak mendukung pengiriman ke grup atau @lid secara langsung');
      err.nonRetryable = true;
      throw err;
    }

    const digits = normalizeDigits(rawTo.split('@')[0]);
    if (digits.length < 8 || digits.length > 16) {
      const err = new Error(`Format nomor tujuan Cloud API tidak valid: ${rawTo}`);
      err.nonRetryable = true;
      throw err;
    }

    const baseUrl = this.getGraphBaseUrl(cfg);
    const contextObj = payload.quotedMessageId ? { message_id: String(payload.quotedMessageId) } : undefined;
    const sentIds = [];

    if (Array.isArray(mediaSpecs) && mediaSpecs.length > 0) {
      const sharedCaption = payload.caption || payload.message || '';
      for (let i = 0; i < mediaSpecs.length; i += 1) {
        const spec = mediaSpecs[i];
        const itemCaption = spec.caption !== undefined ? spec.caption : i === 0 ? sharedCaption : '';
        const { mediaType, bodyObj } = await this._buildMediaObject(
          baseUrl,
          phoneNumberId,
          accessToken,
          spec,
          itemCaption
        );
        const msgId = await this._postMessage(baseUrl, phoneNumberId, accessToken, {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: digits,
          type: mediaType,
          [mediaType]: bodyObj,
          ...(contextObj ? { context: contextObj } : {}),
        });
        if (msgId) sentIds.push(msgId);
      }
    } else if (payload.location && Number.isFinite(Number(payload.location.latitude)) && Number.isFinite(Number(payload.location.longitude))) {
      const msgId = await this._postMessage(baseUrl, phoneNumberId, accessToken, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: digits,
        type: 'location',
        location: {
          latitude: Number(payload.location.latitude),
          longitude: Number(payload.location.longitude),
          name: payload.location.name || undefined,
          address: payload.location.address || payload.location.description || undefined,
        },
        ...(contextObj ? { context: contextObj } : {}),
      });
      if (msgId) sentIds.push(msgId);
    } else if (payload.contact && (payload.contact.name || payload.contact.vcard)) {
      let cName = payload.contact.name ? String(payload.contact.name).trim() : '';
      let cPhoneRaw = payload.contact.phone ? String(payload.contact.phone).trim() : '';
      let cOrg = payload.contact.org ? String(payload.contact.org).trim() : '';
      let cTitle = payload.contact.title ? String(payload.contact.title).trim() : '';
      let cEmail = payload.contact.email ? String(payload.contact.email).trim() : '';
      if ((!cName || !cPhoneRaw) && payload.contact.vcard) {
        const vcard = String(payload.contact.vcard);
        if (!cName) cName = (vcard.match(/^FN(?::|;[^:]*:)(.+)$/im)?.[1] || '').trim() || 'Kontak';
        if (!cPhoneRaw) cPhoneRaw = (vcard.match(/^TEL(?::|;[^:]*:)(.+)$/im)?.[1] || '').trim();
        if (!cOrg) cOrg = (vcard.match(/^ORG(?::|;[^:]*:)(.+)$/im)?.[1] || '').trim();
        if (!cTitle) cTitle = (vcard.match(/^TITLE(?::|;[^:]*:)(.+)$/im)?.[1] || '').trim();
        if (!cEmail) cEmail = (vcard.match(/^EMAIL(?::|;[^:]*:)(.+)$/im)?.[1] || '').trim();
      }
      const cPhone = normalizeDigits(cPhoneRaw);
      if (cName && cPhone) {
        const contactObj = {
          name: { formatted_name: cName, first_name: cName },
          phones: [{ phone: `+${cPhone}`, wa_id: cPhone, type: 'CELL' }],
        };
        if (cOrg || cTitle) {
          contactObj.org = {
            ...(cOrg ? { company: cOrg } : {}),
            ...(cTitle ? { title: cTitle } : {}),
          };
        }
        if (cEmail) {
          contactObj.emails = [{ email: cEmail, type: 'WORK' }];
        }
        const msgId = await this._postMessage(baseUrl, phoneNumberId, accessToken, {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: digits,
          type: 'contacts',
          contacts: [contactObj],
          ...(contextObj ? { context: contextObj } : {}),
        });
        if (msgId) sentIds.push(msgId);
      }
    } else if (payload.template && payload.template.name) {
      const msgId = await this._postMessage(baseUrl, phoneNumberId, accessToken, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: digits,
        type: 'template',
        template: payload.template,
        ...(contextObj ? { context: contextObj } : {}),
      });
      if (msgId) sentIds.push(msgId);
    } else if (payload.interactive && typeof payload.interactive === 'object') {
      const msgId = await this._postMessage(baseUrl, phoneNumberId, accessToken, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: digits,
        type: 'interactive',
        interactive: payload.interactive,
        ...(contextObj ? { context: contextObj } : {}),
      });
      if (msgId) sentIds.push(msgId);
    } else {
      const text = String(payload.message || payload.text || '').trim();
      if (!text) {
        const err = new Error('Isi pesan teks Cloud API kosong');
        err.nonRetryable = true;
        throw err;
      }
      const msgId = await this._postMessage(baseUrl, phoneNumberId, accessToken, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: digits,
        type: 'text',
        text: { preview_url: false, body: text },
        ...(contextObj ? { context: contextObj } : {}),
      });
      if (msgId) sentIds.push(msgId);
    }

    return {
      waMessageId: sentIds[0] || null,
      waMessageIds: sentIds,
      to: `${digits}@c.us`,
      timestamp: Math.floor(Date.now() / 1000),
    };
  }

  verifyWebhookSignature(rawBody, signatureHeader, appSecret) {
    if (!appSecret) return false;
    if (!signatureHeader || typeof signatureHeader !== 'string') return false;
    const expected = `sha256=${crypto
      .createHmac('sha256', String(appSecret))
      .update(rawBody || Buffer.alloc(0))
      .digest('hex')}`;
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signatureHeader.trim(), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  normalizeInboundWebhook(body = {}) {
    const messages = [];
    const statuses = [];
    const entries = Array.isArray(body?.entry) ? body.entry : [];

    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const value = change?.value || {};
        const contacts = Array.isArray(value.contacts) ? value.contacts : [];
        const contactNameByWa = new Map();
        for (const c of contacts) {
          if (c?.wa_id) {
            contactNameByWa.set(normalizeDigits(c.wa_id), c.profile?.name || '');
          }
        }

        const rawStatuses = Array.isArray(value.statuses) ? value.statuses : [];
        for (const st of rawStatuses) {
          if (!st?.id) continue;
          statuses.push({
            waMessageId: String(st.id),
            status: mapCloudAckStatus(st.status),
            recipientId: st.recipient_id ? normalizeDigits(st.recipient_id) : '',
            timestamp: Number(st.timestamp || Math.floor(Date.now() / 1000)),
            errors: Array.isArray(st.errors) ? st.errors : [],
          });
        }

        const rawMsgs = Array.isArray(value.messages) ? value.messages : [];
        for (const m of rawMsgs) {
          if (!m?.id || !m?.from) continue;
          const fromDigits = normalizeDigits(m.from);
          const msgType = String(m.type || 'text').toLowerCase();
          let bodyText = '';
          if (msgType === 'text') bodyText = m.text?.body || '';
          else if (msgType === 'button') bodyText = m.button?.text || '';
          else if (msgType === 'interactive') {
            bodyText = m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '';
          } else if (msgType === 'location' && m.location) {
            const locLabel = [m.location.name, m.location.address].filter(Boolean).join(' - ');
            bodyText = locLabel
              ? `[Lokasi] ${locLabel} (${m.location.latitude}, ${m.location.longitude})`
              : `[Lokasi] ${m.location.latitude}, ${m.location.longitude}`;
          } else if (msgType === 'contacts' && Array.isArray(m.contacts)) {
            const names = m.contacts.map((c) => c?.name?.formatted_name || c?.phones?.[0]?.phone).filter(Boolean);
            bodyText = names.length > 0 ? `[Kontak] ${names.join(', ')}` : '[Kontak]';
          } else if (msgType === 'reaction' && m.reaction) {
            bodyText = m.reaction.emoji ? `[Reaksi] ${m.reaction.emoji}` : '[Reaksi Dihapus]';
          } else if (m[msgType]?.caption) {
            bodyText = m[msgType].caption;
          } else {
            bodyText = `[${msgType}]`;
          }

          const mediaBlock = m[msgType] && typeof m[msgType] === 'object' ? m[msgType] : null;
          messages.push({
            waMessageId: String(m.id),
            from: fromDigits ? `${fromDigits}@c.us` : String(m.from),
            fromDigits,
            senderName: contactNameByWa.get(fromDigits) || fromDigits,
            messageType: msgType,
            body: String(bodyText || ''),
            mediaId: mediaBlock?.id ? String(mediaBlock.id) : null,
            mediaMime: mediaBlock?.mime_type ? String(mediaBlock.mime_type) : null,
            mediaFilename: mediaBlock?.filename ? String(mediaBlock.filename) : null,
            hasMedia: Boolean(mediaBlock?.id),
            timestamp: Number(m.timestamp || Math.floor(Date.now() / 1000)),
            quotedMessageId: m.context?.id || null,
            raw: m,
          });
        }
      }
    }

    return { messages, statuses };
  }

  async verifyCredentials(sessionRecord) {
    const cfg = sessionRecord?.driver_config || {};
    const phoneNumberId = String(cfg.cloudPhoneNumberId || '').trim();
    const accessToken = String(cfg.cloudAccessToken || '').trim();
    if (!phoneNumberId || !accessToken) {
      throw new Error('Kredensial Cloud API (cloudPhoneNumberId / cloudAccessToken) belum diisi');
    }
    const baseUrl = this.getGraphBaseUrl(cfg);
    const res = await this._fetch(
      `${baseUrl}/${encodeURIComponent(phoneNumberId)}?fields=verified_name,display_phone_number,quality_rating`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10000),
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `Meta Graph API verification failed (${res.status})`);
    }
    return data;
  }

  async listMessageTemplates(sessionRecord, { limit = 50 } = {}) {
    const cfg = sessionRecord?.driver_config || {};
    const wabaId = String(cfg.cloudWabaId || '').trim();
    const accessToken = String(cfg.cloudAccessToken || '').trim();
    if (!wabaId || !accessToken) {
      throw new Error('WABA ID (cloudWabaId) dan Access Token wajib diisi untuk mengambil daftar template HSM');
    }
    const baseUrl = this.getGraphBaseUrl(cfg);
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const res = await this._fetch(
      `${baseUrl}/${encodeURIComponent(wabaId)}/message_templates?limit=${safeLimit}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(12000),
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `Gagal memuat template WABA (${res.status})`);
    }
    return Array.isArray(data?.data) ? data.data : [];
  }

  async downloadMedia(sessionRecord, mediaId, { maxBytes = 12 * 1024 * 1024 } = {}) {
    const cfg = sessionRecord?.driver_config || {};
    const accessToken = String(cfg.cloudAccessToken || '').trim();
    if (!mediaId || !accessToken) {
      throw new Error('mediaId atau accessToken Cloud API kosong');
    }
    const baseUrl = this.getGraphBaseUrl(cfg);
    const metaRes = await this._fetch(`${baseUrl}/${encodeURIComponent(String(mediaId))}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10000),
    });
    const meta = await metaRes.json().catch(() => ({}));
    if (!metaRes.ok || !meta?.url) {
      throw new Error(meta?.error?.message || `Gagal membaca metadata media Cloud API (${metaRes.status})`);
    }
    const fileRes = await this._fetch(meta.url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(20000),
    });
    if (!fileRes.ok) {
      throw new Error(`Gagal mengunduh media Cloud API (${fileRes.status})`);
    }
    const contentLength = Number(fileRes.headers?.get?.('content-length') || 0);
    if (contentLength > maxBytes) {
      throw new Error(`Ukuran media Cloud API melebihi batas (${Math.round(maxBytes / (1024 * 1024))} MB)`);
    }
    let buffer;
    if (fileRes.body && typeof fileRes.body.getReader === 'function') {
      const reader = fileRes.body.getReader();
      const chunks = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          received += value.byteLength;
          if (received > maxBytes) {
            try { await reader.cancel(); } catch {}
            throw new Error(`Ukuran media Cloud API melebihi batas (${Math.round(maxBytes / (1024 * 1024))} MB)`);
          }
          chunks.push(Buffer.from(value));
        }
      }
      buffer = Buffer.concat(chunks, received);
    } else {
      const ab = await fileRes.arrayBuffer();
      buffer = Buffer.from(ab);
      if (buffer.length > maxBytes) {
        throw new Error(`Ukuran media Cloud API melebihi batas (${Math.round(maxBytes / (1024 * 1024))} MB)`);
      }
    }
    return {
      buffer,
      mimetype: meta.mime_type || fileRes.headers?.get?.('content-type') || 'application/octet-stream',
      sha256: meta.sha256 || null,
    };
  }

  async sendReaction(sessionRecord, { to, waMessageId, emoji = '' } = {}) {
    const cfg = sessionRecord?.driver_config || {};
    const phoneNumberId = String(cfg.cloudPhoneNumberId || '').trim();
    const accessToken = String(cfg.cloudAccessToken || '').trim();
    const digits = normalizeDigits(String(to || '').split('@')[0]);
    if (!phoneNumberId || !accessToken || !digits || !waMessageId) {
      throw new Error('Data reaksi pesan Cloud API tidak lengkap');
    }
    const baseUrl = this.getGraphBaseUrl(cfg);
    await this._postMessage(baseUrl, phoneNumberId, accessToken, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: digits,
      type: 'reaction',
      reaction: { message_id: String(waMessageId), emoji: String(emoji || '') },
    });
    return { waMessageId, emoji: String(emoji || '') };
  }

  async markMessageRead(sessionRecord, waMessageId) {
    const cfg = sessionRecord?.driver_config || {};
    const phoneNumberId = String(cfg.cloudPhoneNumberId || '').trim();
    const accessToken = String(cfg.cloudAccessToken || '').trim();
    if (!phoneNumberId || !accessToken || !waMessageId) return false;
    const baseUrl = this.getGraphBaseUrl(cfg);
    const res = await this._fetch(`${baseUrl}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: String(waMessageId),
      }),
      signal: AbortSignal.timeout(8000),
    });
    return Boolean(res?.ok);
  }
}

module.exports = {
  CloudApiDriver,
  normalizeDigits,
  mapCloudAckStatus,
};
