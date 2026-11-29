export function extractGdriveId(input) {
  const s = String(input || "").trim();
  if (!s) return "";

  // Match /file/d/<ID>/ or /folders/<ID> or ?id=<ID>
  const patterns = [
    /\/file\/d\/([A-Za-z0-9_-]{15,80})/i,
    /\/folders\/([A-Za-z0-9_-]{15,80})/i,
    /[?&]id=([A-Za-z0-9_-]{15,80})/i,
    /^([A-Za-z0-9_-]{20,80})$/
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m && m[1]) return m[1];
  }
  return "";
}

export function normalizeBibCode(raw) {
  return String(raw || "")
    .toUpperCase()
    .replace(/^#/, "")
    .replace(/[^A-Z0-9]/g, "")
    .trim()
    .slice(0, 16);
}

export function extractBibDigits(code) {
  return String(code || "").replace(/[^0-9]/g, "");
}

const IGNORED_PREFIX_WORDS = new Set([
  "BIB", "IMG", "VID", "MOV", "MP4", "PXL", "DJI", "GOPR", "GX", "GH",
  "WANS", "VISUAL", "PREVIEW", "WM", "WATERMARK", "EVENT", "RUN", "RACE",
  "MARATHON", "HALF", "FULL", "CFD", "CLIP", "CAM", "RAW", "FINAL", "HD"
]);

/**
 * Ekstrak daftar nomor BIB dari nama file video (mendukung 1-3+ BIB per file).
 * Contoh nama file yang didukung:
 *  - "A1234.mp4" -> ["A1234"]
 *  - "A1234_B5678.mp4" -> ["A1234", "B5678"]
 *  - "BIB_A1234_A5678_20261129_061422.mp4" -> ["A1234", "A5678"]
 *  - "Borobudur_1042-2055_06-14-22.mp4" -> ["1042", "2055"]
 */
export function extractBibsFromFilename(filename) {
  const base = String(filename || "")
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .trim();
  if (!base) return [];

  // Buang pola tanggal & jam yang umum (2026-11-29, 20261129, 06-14-22, 06.14.22, 061422)
  const cleaned = base
    .replace(/\b20\d{2}[-_.]?\d{2}[-_.]?\d{2}\b/g, " ")
    .replace(/\b\d{2}[-.:]\d{2}[-.:]\d{2}\b/g, " ")
    .replace(/\b\d{6,}\b/g, " ");

  const tokens = cleaned
    .split(/[^A-Za-z0-9]+/)
    .map((t) => t.trim().toUpperCase())
    .filter(Boolean);

  const found = [];
  const seen = new Set();

  for (const tok of tokens) {
    if (IGNORED_PREFIX_WORDS.has(tok)) continue;

    // Pola 1: Prefix "BIB" menempel, misal "BIBA1234" atau "BIB1234"
    let candidate = tok;
    if (/^BIB[A-Z]{0,2}\d{2,5}[A-Z]?$/.test(candidate)) {
      candidate = candidate.slice(3);
    }

    // Pola 2: Nomor BIB standar (opsional 1-2 huruf + 2-5 angka + opsional 1 huruf)
    // Misal: A1234, B045, 1042, 50231, F201, 10K diabaikan
    if (/^\d{1,2}K$/i.test(candidate)) continue; // Abaikan kategori seperti 5K, 10K, 21K, 42K
    if (/^KM\d+$/i.test(candidate)) continue; // Abaikan penanda KM seperti KM5, KM10
    if (/^(202\d|19\d\d)$/.test(candidate)) continue; // Abaikan tahun 2025/2026

    if (/^[A-Z]{0,2}\d{2,5}[A-Z]?$/.test(candidate)) {
      const norm = normalizeBibCode(candidate);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        found.push(norm);
      }
    }
  }

  return found;
}

export function extractTimeFromFilename(filename) {
  const s = String(filename || "");
  // Cari format jam 06-14-22 / 06.14.22 / 06:14:22
  const m1 = s.match(/(?:^|[^0-9])([01]\d|2[0-3])[-.:]([0-5]\d)[-.:]([0-5]\d)(?:$|[^0-9])/);
  if (m1) return `${m1[1]}:${m1[2]}:${m1[3]}`;

  // Cari format _061422 setelah tanggal 20261129_061422
  const m2 = s.match(/20\d{6}[_-]([01]\d|2[0-3])([0-5]\d)([0-5]\d)/);
  if (m2) return `${m2[1]}:${m2[2]}:${m2[3]}`;

  return "";
}

export function parseManualBibList(rawInput) {
  const tokens = String(rawInput || "")
    .split(/[\s,;|/]+/)
    .map((t) => normalizeBibCode(t))
    .filter((t) => t.length >= 2);
  return Array.from(new Set(tokens));
}
