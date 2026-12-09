/**
 * Offline-safe Unicode Emoji Catalog with Indonesian & English search keywords.
 */

export const EMOJI_CATEGORIES = [
  {
    id: 'greetings',
    label: 'Ekspresi & Salam',
    icon: '😊',
    items: [
      { char: '😊', kw: 'senyum ramah smile happy terima kasih' },
      { char: '🙏', kw: 'terima kasih maaf salam mohon please pray' },
      { char: '👋', kw: 'halo hai sapa wave salam' },
      { char: '😄', kw: 'senang gembira grin' },
      { char: '🙂', kw: 'sopan senyum ringan slight smile' },
      { char: '🤝', kw: 'sepakat kerjasama salaman handshake' },
      { char: '👍', kw: 'oke setuju bagus jempol thumbs up' },
      { char: '👏', kw: 'apresiasi tepuk tangan selamat clap' },
      { char: '❤️', kw: 'hati peduli kasih cinta love' },
      { char: '🌟', kw: 'bintang unggul bintang star' },
      { char: '✨', kw: 'baru spesial bersih sparkles' },
      { char: '🎉', kw: 'selamat perayaan party' },
      { char: '😇', kw: 'tulus ramah halo' },
      { char: '🤗', kw: 'hangat sambut hug' },
      { char: '😔', kw: 'maaf sedih kecewa sorry' },
      { char: '🙌', kw: 'syukur semangat celebrate' },
    ],
  },
  {
    id: 'medical',
    label: 'Medis & RSUD',
    icon: '🏥',
    items: [
      { char: '🏥', kw: 'rumah sakit rsud klinik poliklinik hospital' },
      { char: '🩺', kw: 'dokter periksa stetoskop poli doctor' },
      { char: '💊', kw: 'obat farmasi apotek kapsul medicine' },
      { char: '💉', kw: 'vaksin suntik lab darah injection' },
      { char: '🚑', kw: 'ambulans igd darurat gawat ambulance' },
      { char: '🩹', kw: 'perban luka perawatan bandage' },
      { char: '🧪', kw: 'laboratorium tes sampel lab' },
      { char: '🩻', kw: 'rontgen radiologi xray' },
      { char: '🧬', kw: 'rekam medis genetik hasil' },
      { char: '🌡️', kw: 'suhu demam termometer' },
      { char: '♿', kw: 'kursi roda prioritas akses' },
      { char: '🧑‍⚕️', kw: 'tenaga medis perawat dokter' },
      { char: '😷', kw: 'masker protokol sehat' },
      { char: '🫶', kw: 'peduli layanan kesehatan' },
    ],
  },
  {
    id: 'schedule',
    label: 'Waktu, Lokasi & Dokumen',
    icon: '📅',
    items: [
      { char: '📅', kw: 'jadwal tanggal kalender kontrol date' },
      { char: '⏰', kw: 'jam waktu pengingat alarm clock' },
      { char: '🕒', kw: 'pukul jam buka layanan time' },
      { char: '📍', kw: 'lokasi alamat peta gedung pin map' },
      { char: '📋', kw: 'daftar antrean formulir registrasi clipboard' },
      { char: '📄', kw: 'dokumen surat hasil berkas file' },
      { char: '🪪', kw: 'ktp bpjs kartu identitas rm' },
      { char: '📞', kw: 'telepon hubungi loket call' },
      { char: '💬', kw: 'pesan chat balasan info' },
      { char: '🔗', kw: 'tautan link url' },
      { char: '🧾', kw: 'kwitansi tagihan bukti resep' },
      { char: '🏢', kw: 'gedung kantor lantai ruangan' },
      { char: '🚗', kw: 'parkir kendaraan akses' },
      { char: '📣', kw: 'pengumuman informasi siaran' },
    ],
  },
  {
    id: 'symbols',
    label: 'Status & Penanda',
    icon: '✅',
    items: [
      { char: '✅', kw: 'selesai benar berhasil setuju check ok' },
      { char: '☑️', kw: 'centang pilih daftar' },
      { char: '⚠️', kw: 'peringatan penting perhatian warning' },
      { char: '❗', kw: 'penting seru wajib notice' },
      { char: '❌', kw: 'batal tutup ditolak salah no' },
      { char: 'ℹ️', kw: 'informasi panduan info' },
      { char: '🔔', kw: 'notifikasi pengingat bell' },
      { char: '📌', kw: 'catatan penting sematkan pin' },
      { char: '👉', kw: 'arah lanjut klik pilih pointer' },
      { char: '➡️', kw: 'panah lanjut berikut' },
      { char: '⬇️', kw: 'bawah detail lampiran' },
      { char: '1️⃣', kw: 'satu nomor opsi 1' },
      { char: '2️⃣', kw: 'dua nomor opsi 2' },
      { char: '3️⃣', kw: 'tiga nomor opsi 3' },
      { char: '🔒', kw: 'aman rahasia privasi lock' },
      { char: '🟢', kw: 'aktif buka online hijau' },
    ],
  },
];

export const RECENT_EMOJI_STORAGE_KEY = 'wa_gateway_recent_emojis_v1';

export function loadRecentEmojis() {
  try {
    const raw = localStorage.getItem(RECENT_EMOJI_STORAGE_KEY);
    if (!raw) return ['🙏', '😊', '🏥', '📅', '⏰', '✅', '📍', '📋'];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed.filter((x) => typeof x === 'string' && x.length > 0).slice(0, 16);
    }
  } catch {
    // Ignore restricted storage.
  }
  return ['🙏', '😊', '🏥', '📅', '⏰', '✅', '📍', '📋'];
}

export function recordRecentEmoji(emojiChar) {
  if (!emojiChar) return;
  try {
    const current = loadRecentEmojis().filter((c) => c !== emojiChar);
    const next = [emojiChar, ...current].slice(0, 16);
    localStorage.setItem(RECENT_EMOJI_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore restricted storage.
  }
}

export function searchEmojiCatalog(query = '') {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return null;
  const tokens = q.split(/\s+/).filter(Boolean);
  const matched = [];
  const seen = new Set();
  for (const cat of EMOJI_CATEGORIES) {
    for (const item of cat.items) {
      if (seen.has(item.char)) continue;
      const hay = `${item.char} ${item.kw} ${cat.label}`.toLowerCase();
      if (tokens.every((t) => hay.includes(t))) {
        seen.add(item.char);
        matched.push(item);
      }
    }
  }
  return matched;
}
