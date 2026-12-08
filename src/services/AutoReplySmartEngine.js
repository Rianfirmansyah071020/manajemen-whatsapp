'use strict';

const MessageComposer = require('./MessageComposerService');

const STOPWORDS = new Set([
  'yang', 'dan', 'di', 'ke', 'dari', 'untuk', 'atau', 'ini', 'itu', 'ada',
  'apa', 'apakah', 'bagaimana', 'kapan', 'dimana', 'siapa', 'berapa',
  'dong', 'deh', 'sih', 'nih', 'ya', 'yah', 'kah', 'lah', 'pun',
  'kak', 'pak', 'bapak', 'bu', 'ibu', 'mas', 'mbak', 'bang', 'dok', 'min',
  'tolong', 'mohon', 'mau', 'ingin', 'minta', 'tanya', 'bertanya',
  'saya', 'aku', 'kami', 'kita', 'anda', 'kamu', 'dia', 'nya',
  'kalau', 'jika', 'bila', 'saat', 'waktu', 'bisa', 'dapat',
  'sudah', 'belum', 'akan', 'sedang', 'saja', 'aja', 'tuh',
  'selamat', 'wr', 'wb',
]);

const PROTECTED_ROOTS = new Set([
  'admin', 'alamat', 'anak', 'antre', 'antrean', 'apotek', 'asuransi',
  'bantu', 'bantuan', 'bayar', 'berkas', 'berita', 'bersama', 'besok', 'biaya',
  'bpjs', 'buka', 'checkup', 'daftar', 'darah', 'darurat', 'dimana',
  'dokter', 'dokumen', 'farmasi', 'faskes', 'gawat', 'gigi', 'gratis',
  'hai', 'halo', 'harga', 'hari', 'helo', 'hello', 'humas',
  'igd', 'info', 'informasi', 'jadwal', 'jam', 'jkn',
  'kamar', 'kartu', 'kasih', 'keluhan', 'kis', 'klinik', 'komplain',
  'kritik', 'ktp', 'kunjung', 'lab', 'laboratorium', 'layanan', 'letak', 'lokasi',
  'maaf', 'makasih', 'malam', 'maps', 'mcu', 'minggu',
  'narkoba', 'nomor', 'obat', 'ongkos', 'operasional', 'operator',
  'pagi', 'pasien', 'pelayanan', 'periksa', 'permisi', 'petugas', 'poli',
  'poliklinik', 'posisi', 'praktik', 'pribadi', 'punten',
  'radiologi', 'rajal', 'ranap', 'rawat', 'registrasi', 'resep', 'rontgen',
  'rsud', 'ruang', 'ruangan', 'rujukan', 'salam', 'saran', 'sehat', 'selamat',
  'siang', 'sore', 'spesialis', 'surat', 'swab', 'syarat',
  'tanggal', 'tanya', 'tarif', 'tempat', 'terima', 'terimakasih', 'tolong', 'tutup',
  'ugd', 'usg', 'waktu',
]);

const MULTIWORD_CANONICAL_PATTERNS = [
  [/\b(?:terima\s+kasih|trima\s+kasih|terima\s*kasi+)\b/g, 'terimakasih'],
  [/\b(?:ass?alamu\s+a?laikum|asalamu\s+a?laikum)\b/g, 'assalamualaikum'],
  [/\b(?:rawat\s+jalan)\b/g, 'rawatjalan'],
  [/\b(?:rawat\s+inap)\b/g, 'rawatinap'],
  [/\b(?:gawat\s+darurat)\b/g, 'gawatdarurat'],
  [/\b(?:medical\s+check\s*up|check\s+up)\b/g, 'checkup'],
  [/\b(?:customer\s+service)\b/g, 'cs'],
  [/\b(?:ct\s+scan)\b/g, 'ctscan'],
  [/\b(?:x\s*ray)\b/g, 'xray'],
  [/\b(?:rumah\s+sakit)\b/g, 'rsud'],
  [/\b(?:di\s+mana)\b/g, 'dimana'],
  [/\b(?:bebas\s+narkoba)\b/g, 'narkoba'],
  [/\b(?:cek\s+darah)\b/g, 'darah'],
];

const SLANG_CANONICAL_MAP = {
  yg: 'yang',
  dgn: 'dengan',
  utk: 'untuk',
  sy: 'saya',
  sya: 'saya',
  aku: 'saya',
  ak: 'saya',
  gw: 'saya',
  gue: 'saya',
  km: 'kamu',
  kmu: 'kamu',
  bs: 'bisa',
  bsa: 'bisa',
  tlg: 'tolong',
  mhn: 'mohon',
  kpn: 'kapan',
  dmn: 'dimana',
  dmna: 'dimana',
  gmn: 'bagaimana',
  gmna: 'bagaimana',
  gimana: 'bagaimana',
  bgmn: 'bagaimana',
  brp: 'berapa',
  brpa: 'berapa',
  skrg: 'sekarang',
  skg: 'sekarang',
  skr: 'sekarang',
  bsk: 'besok',
  hr: 'hari',
  hri: 'hari',
  tgl: 'tanggal',
  jm: 'jam',
  nmr: 'nomor',
  nomer: 'nomor',
  no: 'nomor',
  ga: 'tidak',
  gak: 'tidak',
  gk: 'tidak',
  ngga: 'tidak',
  nggak: 'tidak',
  enga: 'tidak',
  enggak: 'tidak',
  tdk: 'tidak',
  tak: 'tidak',
  bpk: 'bapak',
  pak: 'bapak',
  bu: 'ibu',
  kk: 'kak',
  kakak: 'kak',
  mba: 'mbak',
  min: 'admin',
  mimin: 'admin',
  dr: 'dokter',
  dok: 'dokter',
  jdwl: 'jadwal',
  jdw: 'jadwal',
  dft: 'daftar',
  dftr: 'daftar',
  reg: 'registrasi',
  regis: 'registrasi',
  antri: 'antrean',
  antrian: 'antrean',
  antre: 'antrean',
  aslm: 'assalamualaikum',
  askum: 'assalamualaikum',
  asslm: 'assalamualaikum',
  aslmkm: 'assalamualaikum',
  asalamualaikum: 'assalamualaikum',
  assalammualaikum: 'assalamualaikum',
  wassalamualaikum: 'assalamualaikum',
  trmksh: 'terimakasih',
  mksh: 'makasih',
  mks: 'makasih',
  makasi: 'makasih',
  tks: 'makasih',
  thx: 'makasih',
  thanks: 'makasih',
  thank: 'makasih',
  thankyou: 'makasih',
  tq: 'makasih',
  rs: 'rsud',
  inpo: 'info',
  infonya: 'info',
  apotik: 'apotek',
  ambulan: 'ambulans',
  praktek: 'praktik',
  kl: 'kalau',
  klo: 'kalau',
  klw: 'kalau',
  ad: 'ada',
};

const CONCEPT_GROUPS = {
  greeting_casual: ['hai', 'hi', 'hey', 'hei', 'hay', 'halo', 'helo', 'hello', 'hola', 'hy'],
  greeting_islamic: ['assalamualaikum', 'asalamualaikum', 'aslm', 'askum', 'asslm', 'salam'],
  greeting_polite: ['permisi', 'punten'],
  thanks: ['makasih', 'makasi', 'terimakasih', 'trmksh', 'mksh', 'thanks', 'thank', 'thx', 'tks', 'tq'],
  poli: ['poli', 'poliklinik', 'klinik', 'rajal', 'rawatjalan'],
  jadwal: ['jadwal', 'jam', 'waktu', 'buka', 'tutup', 'operasional', 'praktik', 'layanan', 'pelayanan'],
  daftar: ['daftar', 'registrasi', 'antrean', 'booking', 'mendaftar'],
  dokter: ['dokter', 'spesialis', 'dpjp'],
  bpjs: ['bpjs', 'jkn', 'kis', 'rujukan', 'faskes', 'asuransi'],
  igd: ['igd', 'ugd', 'darurat', 'gawatdarurat', 'emergency', 'ambulans'],
  lokasi: ['lokasi', 'alamat', 'dimana', 'maps', 'map', 'tempat', 'letak', 'posisi'],
  biaya: ['biaya', 'tarif', 'harga', 'bayar', 'ongkos', 'gratis'],
  obat: ['obat', 'farmasi', 'apotek', 'resep'],
  lab: ['lab', 'laboratorium', 'darah', 'swab', 'pcr'],
  radiologi: ['radiologi', 'rontgen', 'usg', 'ctscan', 'mri', 'xray'],
  kamar: ['kamar', 'ruang', 'ruangan', 'ranap', 'rawatinap', 'bangsal', 'bed', 'icu', 'nicu'],
  surat: ['surat', 'skd', 'mcu', 'checkup', 'sehat', 'narkoba'],
  bantuan: ['bantuan', 'bantu', 'info', 'informasi', 'panduan', 'petunjuk'],
  petugas: ['cs', 'admin', 'petugas', 'operator', 'humas'],
  keluhan: ['keluhan', 'komplain', 'pengaduan', 'lapor', 'kritik', 'saran'],
  syarat: ['syarat', 'berkas', 'dokumen', 'ktp', 'kk', 'kartu'],
};

const TERM_TO_CONCEPT_GROUPS = new Map();
for (const [groupName, terms] of Object.entries(CONCEPT_GROUPS)) {
  for (const term of terms) {
    const squeezed = term.replace(/(.)\1+/g, '$1');
    for (const key of new Set([term, squeezed])) {
      if (!TERM_TO_CONCEPT_GROUPS.has(key)) {
        TERM_TO_CONCEPT_GROUPS.set(key, new Set());
      }
      TERM_TO_CONCEPT_GROUPS.get(key).add(groupName);
    }
  }
}

let cachedCustomSynonyms = {
  version: -1,
  globalMap: new Map(),
  bySession: new Map(),
  globalPatterns: [],
  patternsBySession: new Map(),
};

function invalidateCustomSynonyms() {
  global.__waCustomSynonymsVersion = (global.__waCustomSynonymsVersion || 0) + 1;
  cachedCustomSynonyms.version = -1;
  smartClauseCache.clear();
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getDynamicTermMap(sessionId = null) {
  const currentVer = global.__waCustomSynonymsVersion || 0;
  if (cachedCustomSynonyms.version !== currentVer) {
    const globalMap = new Map();
    const bySession = new Map();
    const globalPatterns = [];
    const patternsBySession = new Map();
    try {
      const db = require('../config/db');
      if (db && typeof db.isDbOpen === 'function' && db.isDbOpen() && typeof db.listSmartSynonyms === 'function') {
        const rows = db.listSmartSynonyms({ isActive: true });
        for (const r of rows) {
          const groupKey = `custom:${r.canonical_key}`;
          const targetMap = r.session_id
            ? (() => {
                if (!bySession.has(r.session_id)) bySession.set(r.session_id, new Map());
                return bySession.get(r.session_id);
              })()
            : globalMap;
          const targetPatList = r.session_id
            ? (() => {
                if (!patternsBySession.has(r.session_id)) patternsBySession.set(r.session_id, []);
                return patternsBySession.get(r.session_id);
              })()
            : globalPatterns;
          const allTerms = [r.canonical_key, ...(Array.isArray(r.synonyms) ? r.synonyms : [])];
          for (const rawTerm of allTerms) {
            const clean = String(rawTerm || '').trim().toLowerCase();
            if (!clean) continue;
            const hasMulti = /[\s_-]+/.test(clean);
            const collapsed = hasMulti ? clean.replace(/[^a-z0-9]+/g, '') : clean;
            if (hasMulti && collapsed.length >= 3) {
              const parts = clean.split(/[\s_-]+/).filter(Boolean).map(escapeRegExp);
              if (parts.length >= 2) {
                targetPatList.push([new RegExp(`\\b(?:${parts.join('[\\s_]+')})\\b`, 'g'), collapsed]);
              }
            }
            const squeezed = collapsed.replace(/(.)\1+/g, '$1');
            for (const key of new Set([clean, collapsed, squeezed])) {
              if (!key) continue;
              if (!targetMap.has(key)) targetMap.set(key, new Set());
              targetMap.get(key).add(groupKey);
            }
          }
        }
      }
    } catch {
      // Fall back safely when DB is unavailable in pure unit tests.
    }
    cachedCustomSynonyms = {
      version: currentVer,
      globalMap,
      bySession,
      globalPatterns,
      patternsBySession,
    };
  }
  const sMap = sessionId && cachedCustomSynonyms.bySession.has(sessionId) ? cachedCustomSynonyms.bySession.get(sessionId) : null;
  const sPats =
    sessionId && cachedCustomSynonyms.patternsBySession.has(sessionId)
      ? cachedCustomSynonyms.patternsBySession.get(sessionId)
      : null;
  return {
    globalMap: cachedCustomSynonyms.globalMap,
    sessionMap: sMap,
    multiwordPatterns: sPats
      ? [...cachedCustomSynonyms.globalPatterns, ...sPats]
      : cachedCustomSynonyms.globalPatterns,
  };
}

function squeezeRepeats(word) {
  return String(word || '').replace(/(.)\1+/g, '$1');
}

function cleanTextForSmart(raw, extraMaps = null) {
  let text = String(raw || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .toLowerCase();

  // Remove internal apostrophes so words like assalamu'alaikum or jum'at remain contiguous.
  text = text.replace(/([a-z0-9])['’`]([a-z0-9])/g, '$1$2');
  // Replace non-alphanumeric separators (punctuation, WA markdown, emojis) with spaces.
  text = text.replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim();

  for (const [rx, replacement] of MULTIWORD_CANONICAL_PATTERNS) {
    text = text.replace(rx, replacement);
  }
  if (extraMaps?.multiwordPatterns) {
    for (const [rx, replacement] of extraMaps.multiwordPatterns) {
      text = text.replace(rx, replacement);
    }
  }
  return text.replace(/\s+/g, ' ').trim();
}

function stemIndonesian(word) {
  let w = String(word || '').trim();
  if (w.length < 4 || PROTECTED_ROOTS.has(w)) return w;

  // 1. Strip possessive / particle suffixes first.
  for (const suf of ['nya', 'lah', 'kah', 'pun', 'ku', 'mu']) {
    if (w.length - suf.length >= 3 && w.endsWith(suf)) {
      w = w.slice(0, -suf.length);
      break;
    }
  }
  if (PROTECTED_ROOTS.has(w) || w.length < 4) return w;

  // 2. Strip derivational prefixes + optional -an/-kan/-i suffixes safely.
  const hadPrefix =
    /^(?:meng|meny|mem|men|me|peng|peny|pem|pen|pe|ber|ter|per|di|ke|se)/.test(w);
  let base = w;

  if (base.startsWith('peng') && base.length >= 7) base = base.slice(4);
  else if (base.startsWith('peny') && base.length >= 7) base = `s${base.slice(4)}`;
  else if (base.startsWith('pem') && base.length >= 6) base = base.slice(3);
  else if (base.startsWith('pen') && base.length >= 6) base = base.slice(3);
  else if (base.startsWith('meng') && base.length >= 7) base = base.slice(4);
  else if (base.startsWith('meny') && base.length >= 7) base = `s${base.slice(4)}`;
  else if (base.startsWith('mem') && base.length >= 6) base = base.slice(3);
  else if (base.startsWith('men') && base.length >= 6) base = base.slice(3);
  else if (base.startsWith('ber') && base.length >= 6) base = base.slice(3);
  else if (base.startsWith('ter') && base.length >= 6) base = base.slice(3);
  else if (base.startsWith('per') && base.length >= 6) base = base.slice(3);
  else if (base.startsWith('di') && base.length >= 5) base = base.slice(2);
  else if (base.startsWith('ke') && base.length >= 5) base = base.slice(2);

  if (base.length >= 4 && !PROTECTED_ROOTS.has(base)) {
    for (const suf of ['kan', 'an', 'i']) {
      if ((hadPrefix || suf !== 'i') && base.length - suf.length >= 4 && base.endsWith(suf)) {
        const candidate = base.slice(0, -suf.length);
        if (candidate.length >= 4 || PROTECTED_ROOTS.has(candidate)) {
          base = candidate;
          break;
        }
      }
    }
  }

  return base.length >= 3 ? base : w;
}

function buildStemVariants(rawWord, baseStem) {
  const variants = new Set([baseStem]);
  const w = String(rawWord || '').toLowerCase();
  const stripSuf = (s) => {
    for (const suf of ['kan', 'an', 'i']) {
      if (s.length - suf.length >= 4 && s.endsWith(suf)) {
        return s.slice(0, -suf.length);
      }
    }
    return s;
  };
  if (/^(?:pem|mem)[aeiou]/.test(w)) {
    variants.add(stripSuf(`p${w.slice(3)}`));
  } else if (/^(?:pen|men)[aeiou]/.test(w)) {
    variants.add(stripSuf(`t${w.slice(3)}`));
  } else if (/^(?:peng|meng)[aeiou]/.test(w)) {
    variants.add(stripSuf(`k${w.slice(4)}`));
  }
  return Array.from(variants).filter((v) => v.length >= 3);
}

function buildTokenProfile(rawToken, extraMaps = null) {
  const raw = String(rawToken || '').trim().toLowerCase();
  const squeezedRaw = squeezeRepeats(raw);
  const canonical = SLANG_CANONICAL_MAP[raw] || SLANG_CANONICAL_MAP[squeezedRaw] || raw;
  const squeezed = squeezeRepeats(canonical);
  const stem = stemIndonesian(canonical);
  const squeezedStem = squeezeRepeats(stem);
  const stemVariants = buildStemVariants(canonical, stem);

  const conceptGroups = new Set();
  for (const probe of new Set([raw, squeezedRaw, canonical, squeezed, stem, squeezedStem, ...stemVariants])) {
    const groups = TERM_TO_CONCEPT_GROUPS.get(probe);
    if (groups) {
      for (const g of groups) conceptGroups.add(g);
    }
    if (extraMaps?.globalMap) {
      const gDyn = extraMaps.globalMap.get(probe);
      if (gDyn) {
        for (const g of gDyn) conceptGroups.add(g);
      }
    }
    if (extraMaps?.sessionMap) {
      const sDyn = extraMaps.sessionMap.get(probe);
      if (sDyn) {
        for (const g of sDyn) conceptGroups.add(g);
      }
    }
  }

  return {
    raw,
    squeezedRaw,
    canonical,
    squeezed,
    stem,
    squeezedStem,
    stemVariants,
    conceptGroups,
  };
}

function tokenizeSmartText(rawText, sessionId = null) {
  const extraMaps = getDynamicTermMap(sessionId);
  const cleaned = cleanTextForSmart(rawText, extraMaps);
  if (!cleaned) return { cleaned: '', tokens: [] };
  const parts = cleaned.split(/\s+/).filter(Boolean);
  return {
    cleaned,
    tokens: parts.map((tok) => buildTokenProfile(tok, extraMaps)),
  };
}

function damerauLevenshteinDistance(a, b) {
  const lenA = a.length;
  const lenB = b.length;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;

  const dp = Array.from({ length: lenA + 1 }, () => new Array(lenB + 1).fill(0));
  for (let i = 0; i <= lenA; i += 1) dp[i][0] = i;
  for (let j = 0; j <= lenB; j += 1) dp[0][j] = j;

  for (let i = 1; i <= lenA; i += 1) {
    for (let j = 1; j <= lenB; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
    }
  }
  return dp[lenA][lenB];
}

function scoreTokenMatch(kwTok, msgTok) {
  if (!kwTok || !msgTok) return { score: 0, kind: 'none' };

  if (kwTok.canonical === msgTok.canonical || kwTok.raw === msgTok.raw) {
    return { score: 1.0, kind: 'exact' };
  }
  if (kwTok.squeezed === msgTok.squeezed || kwTok.squeezedRaw === msgTok.squeezedRaw) {
    return { score: 0.97, kind: 'elongation' };
  }
  if (kwTok.stem.length >= 3 && kwTok.stem === msgTok.stem) {
    return { score: 0.92, kind: 'stem' };
  }
  if (
    Array.isArray(kwTok.stemVariants) &&
    Array.isArray(msgTok.stemVariants) &&
    kwTok.stemVariants.some((sv) => msgTok.stemVariants.includes(sv))
  ) {
    return { score: 0.92, kind: 'stem' };
  }
  if (kwTok.squeezedStem.length >= 3 && kwTok.squeezedStem === msgTok.squeezedStem) {
    return { score: 0.90, kind: 'stem_elongation' };
  }

  for (const grp of kwTok.conceptGroups) {
    if (msgTok.conceptGroups.has(grp)) {
      return { score: 0.86, kind: 'synonym' };
    }
  }

  // Only allow fuzzy typo matching on words with squeezed length >= 5 so short words like "hai" never match "hari".
  const a = kwTok.squeezed;
  const b = msgTok.squeezed;
  if (a.length >= 5 && b.length >= 5) {
    const firstMatchesOrSwapped = a[0] === b[0] || (a[0] === b[1] && a[1] === b[0]);
    const maxLen = Math.max(a.length, b.length);
    const maxEdits = maxLen >= 8 ? 2 : 1;
    if (firstMatchesOrSwapped && Math.abs(a.length - b.length) <= maxEdits) {
      const dist = damerauLevenshteinDistance(a, b);
      const sim = 1 - dist / maxLen;
      if (dist <= maxEdits && sim >= 0.78) {
        return { score: dist === 1 ? 0.82 : 0.77, kind: 'typo' };
      }
    }
  }

  return { score: 0, kind: 'none' };
}

function parseSmartClauses(rawKeyword, sessionId = null) {
  const clausesRaw = String(rawKeyword || '')
    .split(/[,;|\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const extraMaps = getDynamicTermMap(sessionId);

  return clausesRaw.map((clauseText) => {
    const rawParts = clauseText.split(/\s+/).filter(Boolean);
    const positiveWords = [];
    const negativeWords = [];

    for (const part of rawParts) {
      if ((part.startsWith('-') || part.startsWith('!')) && part.length > 1) {
        const cleanedNeg = cleanTextForSmart(part.slice(1), extraMaps);
        if (cleanedNeg) {
          for (const w of cleanedNeg.split(/\s+/).filter(Boolean)) {
            negativeWords.push(w);
          }
        }
      } else {
        positiveWords.push(part);
      }
    }

    const posParsed = tokenizeSmartText(positiveWords.join(' '), sessionId);
    const nonStopTokens = posParsed.tokens.filter((t) => !STOPWORDS.has(t.canonical) && !STOPWORDS.has(t.squeezed));
    const coreTokens = nonStopTokens.length > 0 ? nonStopTokens : posParsed.tokens;

    return {
      clauseText,
      cleanedPhrase: posParsed.cleaned,
      coreTokens,
      excludedTokens: negativeWords.map((w) => buildTokenProfile(w, extraMaps)),
    };
  }).filter((c) => c.coreTokens.length > 0);
}

function describeMatchKinds(kinds, usedContext) {
  if (usedContext) return 'Cocok lanjutan konteks percakapan sebelumnya';
  const set = new Set(kinds);
  if (set.has('exact') && set.size === 1) return 'Cocok tepat dengan konteks kata kunci';
  if (set.has('elongation')) return 'Cocok variasi huruf berulang (mis. hai -> haii)';
  if (set.has('stem') || set.has('stem_elongation')) return 'Cocok bentuk kata/imbuhan terkait';
  if (set.has('synonym')) return 'Cocok sinonim/maksud konteks yang sama';
  if (set.has('typo')) return 'Cocok toleransi typo penulisan';
  return 'Cocok konteks kata kunci';
}

function evaluateSmartClause(clause, currentParsed, contextTokens = []) {
  const currentTokens = currentParsed.tokens;
  if (currentTokens.length === 0 || clause.coreTokens.length === 0) return null;

  // Reject immediately if any explicit exclusion (-kata / !kata) appears directly in incoming message.
  for (const exclTok of clause.excludedTokens) {
    for (const msgTok of currentTokens) {
      const exclRes = scoreTokenMatch(exclTok, msgTok);
      if (exclRes.score >= 0.85) return null;
    }
  }

  // Fast exact phrase check on normalized text.
  const exactPhraseBonus =
    clause.cleanedPhrase && currentParsed.cleaned.includes(clause.cleanedPhrase) ? 0.05 : 0;

  let totalScore = 0;
  let directMatches = 0;
  let strongDirectMatches = 0;
  let substantiveDirectMatches = 0;
  let usedContext = false;
  const matchedKinds = [];
  const matchedWords = [];

  for (const kwTok of clause.coreTokens) {
    let bestDirect = { score: 0, kind: 'none', word: '', isStop: false };
    for (const msgTok of currentTokens) {
      const m = scoreTokenMatch(kwTok, msgTok);
      if (m.score > bestDirect.score) {
        bestDirect = {
          score: m.score,
          kind: m.kind,
          word: msgTok.raw,
          isStop: STOPWORDS.has(msgTok.canonical) || STOPWORDS.has(msgTok.squeezed),
        };
      }
    }

    let chosen = bestDirect;
    let fromContext = false;

    // Single-token rules must match directly in the current message; multi-token rules can borrow context.
    if (clause.coreTokens.length >= 2 && bestDirect.score < 0.72 && contextTokens.length > 0) {
      let bestCtx = { score: 0, kind: 'none', word: '' };
      for (const ctxTok of contextTokens) {
        const m = scoreTokenMatch(kwTok, ctxTok);
        const discounted = m.score * 0.78;
        if (discounted > bestCtx.score) {
          bestCtx = { score: discounted, kind: m.kind, word: ctxTok.raw };
        }
      }
      if (bestCtx.score >= 0.72) {
        chosen = bestCtx;
        fromContext = true;
        usedContext = true;
      }
    }

    if (chosen.score < 0.72) return null;

    if (!fromContext) {
      directMatches += 1;
      if (chosen.score >= 0.85) strongDirectMatches += 1;
      if (!chosen.isStop && chosen.score >= 0.82) substantiveDirectMatches += 1;
    }
    totalScore += chosen.score;
    matchedKinds.push(chosen.kind);
    matchedWords.push(chosen.word);
  }

  const k = clause.coreTokens.length;
  const avgScore = totalScore / k;
  if (k === 1) {
    if (directMatches < 1 || avgScore < 0.82) return null;
  } else {
    if (usedContext) {
      if (strongDirectMatches < 1 || substantiveDirectMatches < 1 || avgScore < 0.80) return null;
    } else {
      const minDirectRequired = Math.ceil(k / 2);
      if (strongDirectMatches < 1 || directMatches < minDirectRequired || avgScore < 0.80) return null;
    }
  }

  // Specificity boost so multi-word intent ("jadwal poli") outranks 1-word greeting ("hai") at equal priority.
  const specificityBonus = Math.min(0.20, directMatches * 0.045) + exactPhraseBonus;
  const rankingScore = Number((avgScore + specificityBonus).toFixed(4));

  return {
    matched: true,
    score: Number(Math.min(1, avgScore).toFixed(3)),
    rankingScore,
    matchedClause: clause.clauseText,
    matchedWords,
    usedConversationContext: usedContext,
    reason: describeMatchKinds(matchedKinds, usedContext),
  };
}

const smartClauseCache = new Map();
let smartClauseCacheVersion = -1;
const safeRegexCache = new Map();
const MAX_RULE_CACHE_ENTRIES = 500;

function getCachedSmartClauses(rawKeyword, sessionId) {
  const currentVersion = Number(global.__waCustomSynonymsVersion || 0);
  if (smartClauseCacheVersion !== currentVersion) {
    smartClauseCache.clear();
    smartClauseCacheVersion = currentVersion;
  }
  const key = `${sessionId || ''}:${rawKeyword}`;
  if (smartClauseCache.has(key)) return smartClauseCache.get(key);
  const parsed = parseSmartClauses(rawKeyword, sessionId);
  if (smartClauseCache.size >= MAX_RULE_CACHE_ENTRIES) {
    smartClauseCache.clear();
  }
  smartClauseCache.set(key, parsed);
  return parsed;
}

function getCachedSafeRegex(rawKeyword) {
  if (safeRegexCache.has(rawKeyword)) return safeRegexCache.get(rawKeyword);
  const chk = MessageComposer.validateSafeRegexPattern(rawKeyword);
  if (safeRegexCache.size >= MAX_RULE_CACHE_ENTRIES) {
    safeRegexCache.clear();
  }
  safeRegexCache.set(rawKeyword, chk);
  return chk;
}

function buildContextTokenList(contextMessages = [], sessionId = null) {
  const contextTokens = [];
  for (const cm of Array.isArray(contextMessages) ? contextMessages : []) {
    const content = typeof cm === 'string' ? cm : cm?.content;
    if (!content) continue;
    const parsedCtx = tokenizeSmartText(content, sessionId);
    for (const tok of parsedCtx.tokens) {
      if (!STOPWORDS.has(tok.canonical) && !tok.conceptGroups.has('greeting_casual')) {
        contextTokens.push(tok);
      }
    }
  }
  return contextTokens;
}

function evaluateSmartKeywordMatch(rawKeyword, text, contextMessages = [], sessionId = null, precomputed = null) {
  const currentParsed = precomputed?.currentParsed || tokenizeSmartText(text, sessionId);
  if (currentParsed.tokens.length === 0) return { matched: false, score: 0, rankingScore: 0 };

  const clauses = getCachedSmartClauses(rawKeyword, sessionId);
  if (clauses.length === 0) return { matched: false, score: 0, rankingScore: 0 };

  const contextTokens = precomputed?.contextTokens || buildContextTokenList(contextMessages, sessionId);

  let best = null;
  for (const clause of clauses) {
    const res = evaluateSmartClause(clause, currentParsed, contextTokens);
    if (res && (!best || res.rankingScore > best.rankingScore)) {
      best = res;
    }
  }

  if (!best) {
    return {
      matched: false,
      score: 0,
      rankingScore: 0,
      normalizedInput: currentParsed.tokens.map((t) => t.canonical),
    };
  }

  return {
    ...best,
    normalizedInput: currentParsed.tokens.map((t) => t.canonical),
  };
}

function evaluateRuleMatch(rule, text, hasText = true, contextMessages = [], precomputed = null) {
  if (!hasText || !text || !rule) return { matched: false, score: 0, rankingScore: 0 };
  const rawKeyword = String(rule.keyword || '').trim();
  if (!rawKeyword) return { matched: false, score: 0, rankingScore: 0 };

  if (rule.match_type === 'exact') {
    const matched = text.toLowerCase() === rawKeyword.toLowerCase();
    return {
      matched,
      score: matched ? 1 : 0,
      rankingScore: matched ? 1.2 : 0,
      reason: matched ? 'Persis sama dengan kata kunci' : '',
    };
  }

  if (rule.match_type === 'regex') {
    const check = getCachedSafeRegex(rawKeyword);
    if (!check.ok || !check.regex) return { matched: false, score: 0, rankingScore: 0 };
    if (check.regex.global || check.regex.sticky) check.regex.lastIndex = 0;
    const matched = check.regex.test(text);
    return {
      matched,
      score: matched ? 1 : 0,
      rankingScore: matched ? 1.1 : 0,
      reason: matched ? 'Cocok pola RegExp' : '',
    };
  }

  if (rule.match_type === 'smart') {
    return evaluateSmartKeywordMatch(rawKeyword, text, contextMessages, rule.session_id || null, precomputed);
  }

  // Legacy 'contains'
  const matched = text.toLowerCase().includes(rawKeyword.toLowerCase());
  const lenBoost = Math.min(0.15, rawKeyword.length * 0.004);
  return {
    matched,
    score: matched ? 1 : 0,
    rankingScore: matched ? 1.0 + lenBoost : 0,
    reason: matched ? 'Mengandung potongan kata kunci' : '',
  };
}

function selectBestMatchingRule(rules = [], text, { hasText = true, contextMessages = [] } = {}) {
  const candidates = [];
  const precomputedBySession = new Map();
  const hasAnySmart = rules.some((r) => r?.match_type === 'smart');
  if (hasAnySmart && hasText && text) {
    const sessionIds = new Set(rules.filter((r) => r?.match_type === 'smart').map((r) => r.session_id || ''));
    for (const sid of sessionIds) {
      precomputedBySession.set(sid, {
        currentParsed: tokenizeSmartText(text, sid || null),
        contextTokens: buildContextTokenList(contextMessages, sid || null),
      });
    }
  }
  for (let idx = 0; idx < rules.length; idx += 1) {
    const rule = rules[idx];
    const pre = rule?.match_type === 'smart' ? precomputedBySession.get(rule.session_id || '') || null : null;
    const evalRes = evaluateRuleMatch(rule, text, hasText, contextMessages, pre);
    if (evalRes.matched) {
      candidates.push({
        rule,
        evalRes,
        priority: Number(rule.priority ?? 100),
        originalOrder: idx,
      });
    }
  }

  if (candidates.length === 0) return { winner: null, candidates: [] };

  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    // Preserve strict original DB ordering when comparing two legacy (non-smart) rules at the same priority.
    if (a.rule.match_type !== 'smart' && b.rule.match_type !== 'smart') {
      return a.originalOrder - b.originalOrder;
    }
    if (b.evalRes.rankingScore !== a.evalRes.rankingScore) {
      return b.evalRes.rankingScore - a.evalRes.rankingScore;
    }
    return a.originalOrder - b.originalOrder;
  });

  return {
    winner: candidates[0],
    candidates,
  };
}

module.exports = {
  squeezeRepeats,
  cleanTextForSmart,
  stemIndonesian,
  tokenizeSmartText,
  damerauLevenshteinDistance,
  evaluateSmartKeywordMatch,
  evaluateRuleMatch,
  selectBestMatchingRule,
  invalidateCustomSynonyms,
};
