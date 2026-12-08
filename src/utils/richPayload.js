'use strict';

function cleanSingleLine(val) {
  return String(val ?? '')
    .replace(/[\r\n\s]+/g, ' ')
    .trim();
}

function normalizePhoneDigits(phone) {
  let digits = String(phone ?? '').replace(/\D/g, '');
  if (digits.startsWith('0')) {
    digits = `62${digits.slice(1)}`;
  }
  return digits;
}

function escapeVcardValue(val) {
  return cleanSingleLine(val).replace(/([\\,;])/g, '\\$1');
}

function buildVcardText(contact = {}) {
  const existingVcard = String(contact.vcard || '').trim();
  if (existingVcard) return existingVcard;

  const cleanName = escapeVcardValue(contact.name || '');
  const cleanPhone = normalizePhoneDigits(contact.phone || '');
  const cleanOrg = escapeVcardValue(contact.org || '');
  const cleanTitle = escapeVcardValue(contact.title || '');
  const cleanEmail = cleanSingleLine(contact.email || '');

  const lines = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `FN:${cleanName}`,
    ...(cleanOrg ? [`ORG:${cleanOrg}`] : []),
    ...(cleanTitle ? [`TITLE:${cleanTitle}`] : []),
    ...(cleanEmail ? [`EMAIL;TYPE=INTERNET:${cleanEmail}`] : []),
    `TEL;type=CELL;type=VOICE;waid=${cleanPhone}:+${cleanPhone}`,
    'END:VCARD',
  ];
  return lines.join('\n');
}

function normalizeLocationPayload(raw) {
  if (raw === undefined || raw === null) return { value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Payload lokasi harus berupa objek' };
  }
  const hasLat = raw.latitude !== undefined && raw.latitude !== null && String(raw.latitude).trim() !== '';
  const hasLng = raw.longitude !== undefined && raw.longitude !== null && String(raw.longitude).trim() !== '';
  if (!hasLat && !hasLng && !raw.name && !raw.address && !raw.description) {
    return { value: null };
  }
  const latitude = Number(raw.latitude);
  const longitude = Number(raw.longitude);
  if (
    !hasLat ||
    !hasLng ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return { error: 'Koordinat lokasi tidak valid (Latitude -90..90 dan Longitude -180..180)' };
  }
  const name = cleanSingleLine(raw.name || '');
  const address = cleanSingleLine(raw.address || raw.description || '');
  return {
    value: {
      latitude,
      longitude,
      ...(name ? { name } : {}),
      ...(address ? { address } : {}),
    },
  };
}

function normalizePollPayload(raw) {
  if (raw === undefined || raw === null) return { value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Payload poll harus berupa objek' };
  }
  const title = cleanSingleLine(raw.title || '');
  const rawOptions = Array.isArray(raw.options) ? raw.options : [];
  if (!title && rawOptions.length === 0) return { value: null };

  const deduped = [];
  const seen = new Set();
  for (const item of rawOptions) {
    const cleanOpt = cleanSingleLine(item);
    if (!cleanOpt || seen.has(cleanOpt)) continue;
    seen.add(cleanOpt);
    deduped.push(cleanOpt);
    if (deduped.length >= 12) break;
  }

  if (!title || deduped.length < 2) {
    return { error: 'Poll wajib memiliki pertanyaan dan minimal 2 opsi jawaban yang unik (maks. 12 opsi)' };
  }

  return {
    value: {
      title,
      options: deduped,
      allowMultipleAnswers: Boolean(raw.allowMultipleAnswers),
    },
  };
}

function normalizeContactPayload(raw) {
  if (raw === undefined || raw === null) return { value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Payload kontak (vCard) harus berupa objek' };
  }
  const vcard = String(raw.vcard || '').trim();
  const name = cleanSingleLine(raw.name || '');
  const rawPhone = cleanSingleLine(raw.phone || '');
  const phoneDigits = normalizePhoneDigits(rawPhone);
  const org = cleanSingleLine(raw.org || raw.organization || '');
  const title = cleanSingleLine(raw.title || '');
  const email = cleanSingleLine(raw.email || '');

  if (!vcard && !name && !rawPhone) return { value: null };
  if (!vcard && (!name || phoneDigits.length < 5 || phoneDigits.length > 20)) {
    return { error: 'Kartu kontak (vCard) membutuhkan nama tampilan dan nomor WhatsApp yang valid' };
  }

  return {
    value: {
      ...(vcard ? { vcard } : {}),
      ...(name ? { name } : {}),
      ...(rawPhone ? { phone: phoneDigits || rawPhone } : {}),
      ...(org ? { org } : {}),
      ...(title ? { title } : {}),
      ...(email ? { email } : {}),
    },
  };
}

function normalizeEventPayload(raw) {
  if (raw === undefined || raw === null) return { value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Payload acara (event) harus berupa objek' };
  }
  const name = cleanSingleLine(raw.name || '');
  const startRaw = raw.startTime ? String(raw.startTime).trim() : '';
  if (!name && !startRaw) return { value: null };

  const startDt = startRaw ? new Date(startRaw) : null;
  if (!name || !startDt || Number.isNaN(startDt.getTime())) {
    return { error: 'Acara membutuhkan nama acara dan waktu mulai yang valid' };
  }

  let endIso;
  if (raw.endTime !== undefined && raw.endTime !== null && String(raw.endTime).trim() !== '') {
    const endDt = new Date(raw.endTime);
    if (Number.isNaN(endDt.getTime())) {
      return { error: 'Waktu selesai acara tidak valid' };
    }
    if (endDt.getTime() < startDt.getTime()) {
      return { error: 'Waktu selesai acara tidak boleh lebih awal dari waktu mulai' };
    }
    endIso = String(raw.endTime).trim();
  }

  const location = cleanSingleLine(raw.location || '');
  const description = String(raw.description || '').trim();
  const callType = ['video', 'voice', 'none'].includes(raw.callType) ? raw.callType : 'none';

  return {
    value: {
      name,
      startTime: startRaw,
      ...(endIso ? { endTime: endIso } : {}),
      ...(location ? { location } : {}),
      ...(description ? { description } : {}),
      callType,
      ...(raw.isEventCanceled ? { isEventCanceled: true } : {}),
    },
  };
}

function parseObjectOrJson(raw, label) {
  if (raw === undefined || raw === null || raw === '') return { empty: true };
  let obj = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { empty: true };
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return { error: `Payload ${label} bukan JSON valid` };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { error: `Payload ${label} harus berupa objek` };
  }
  return { obj };
}

function normalizeCloudTemplatePayload(raw) {
  const parsed = parseObjectOrJson(raw, 'template');
  if (parsed.empty) return { value: null };
  if (parsed.error) return { error: parsed.error };
  const obj = parsed.obj;
  if (Object.keys(obj).length === 0) return { value: null };

  const name = cleanSingleLine(obj.name || '');
  if (!name) {
    return { error: 'Field template.name wajib diisi untuk pesan template Cloud API (HSM)' };
  }
  let languageObj = { code: 'id' };
  if (typeof obj.language === 'string' && obj.language.trim()) {
    languageObj = { code: obj.language.trim() };
  } else if (obj.language && typeof obj.language === 'object' && obj.language.code) {
    languageObj = {
      code: String(obj.language.code).trim() || 'id',
      ...(obj.language.policy ? { policy: String(obj.language.policy).trim() } : {}),
    };
  }
  return {
    value: {
      name,
      language: languageObj,
      ...(Array.isArray(obj.components) ? { components: obj.components } : {}),
    },
  };
}

function normalizeInteractivePayload(raw) {
  const parsed = parseObjectOrJson(raw, 'interactive');
  if (parsed.empty) return { value: null };
  if (parsed.error) return { error: parsed.error };
  const obj = parsed.obj;
  if (Object.keys(obj).length === 0) return { value: null };

  const kind = cleanSingleLine(obj.type || '');
  if (!['button', 'list', 'cta_url', 'flow', 'product', 'product_list', 'location_request_message', 'address_message', 'carousel'].includes(kind)) {
    return { error: 'Field interactive.type tidak valid (gunakan button, list, cta_url, flow, dll.)' };
  }
  if (!obj.action || typeof obj.action !== 'object') {
    return { error: 'Field interactive.action wajib diisi untuk pesan interaktif Cloud API' };
  }
  if (!obj.body || typeof obj.body !== 'object' || !String(obj.body.text || '').trim()) {
    return { error: 'Field interactive.body.text wajib diisi untuk pesan interaktif Cloud API' };
  }
  return {
    value: {
      ...obj,
      type: kind,
    },
  };
}

function validateRichPayloads(raw = {}) {
  const locRes = normalizeLocationPayload(raw.location);
  if (locRes.error) return { ok: false, error: locRes.error };

  const pollRes = normalizePollPayload(raw.poll);
  if (pollRes.error) return { ok: false, error: pollRes.error };

  const contactRes = normalizeContactPayload(raw.contact);
  if (contactRes.error) return { ok: false, error: contactRes.error };

  const eventRes = normalizeEventPayload(raw.event);
  if (eventRes.error) return { ok: false, error: eventRes.error };

  const templateRes = normalizeCloudTemplatePayload(raw.template);
  if (templateRes.error) return { ok: false, error: templateRes.error };

  const interactiveRes = normalizeInteractivePayload(raw.interactive);
  if (interactiveRes.error) return { ok: false, error: interactiveRes.error };

  return {
    ok: true,
    location: locRes.value,
    poll: pollRes.value,
    contact: contactRes.value,
    event: eventRes.value,
    template: templateRes.value,
    interactive: interactiveRes.value,
  };
}

function formatRichContentSummary({
  hasMedia = false,
  location = null,
  poll = null,
  contact = null,
  event = null,
  template = null,
  interactive = null,
} = {}) {
  if (hasMedia) return { messageType: 'media', preview: '' };
  if (location) {
    const locTitle = location.name || `${location.latitude},${location.longitude}`;
    const addrSuffix = location.address ? ` - ${location.address}` : '';
    return { messageType: 'location', preview: `[Lokasi: ${locTitle}${addrSuffix}]` };
  }
  if (poll) {
    return { messageType: 'poll', preview: `[Polling: ${poll.title}]` };
  }
  if (contact) {
    return { messageType: 'vcard', preview: `[Kontak: ${contact.name || contact.phone || 'vCard'}]` };
  }
  if (event) {
    return { messageType: 'event', preview: `[Acara: ${event.name}]` };
  }
  if (template) {
    return { messageType: 'template', preview: `[Template HSM: ${template.name}]` };
  }
  if (interactive) {
    const snippet = cleanSingleLine(interactive.body?.text || interactive.type || 'pesan').slice(0, 80);
    return { messageType: 'interactive', preview: `[Interaktif: ${snippet}]` };
  }
  return { messageType: 'text', preview: '' };
}

module.exports = {
  buildRichPreviewLabel: formatRichContentSummary,
  buildVcardText,
  formatRichContentSummary,
  normalizeCloudTemplatePayload,
  normalizeContactPayload,
  normalizeEventPayload,
  normalizeInteractivePayload,
  normalizeLocationPayload,
  normalizePollPayload,
  validateRichPayloads,
};
