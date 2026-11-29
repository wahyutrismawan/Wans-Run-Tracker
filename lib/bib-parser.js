export function extractGdriveId(input) {
  const s = String(input || "").trim();
  if (!s) return "";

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
  "DSC", "MVI", "WANS", "VISUAL", "PREVIEW", "WM", "WATERMARK", "EVENT",
  "RUN", "RACE", "MARATHON", "HALF", "FULL", "HM", "FM", "CFD", "CLIP",
  "CAM", "RAW", "FINAL", "HD", "FHD", "UHD", "4K", "FPS", "SONY"
]);

function stripDateTimeFromName(baseName) {
  return String(baseName || "")
    // Tanggal YYYY-MM-DD / YYYY_MM_DD / YYYY.MM.DD (bekerja meski diapit underscore!)
    .replace(/(^|[^0-9])20\d{2}[-_.](?:0[1-9]|1[0-2])[-_.](?:0[1-9]|[12]\d|3[01])(?=$|[^0-9])/g, "$1 ")
    // Tanggal rapat YYYYMMDD
    .replace(/(^|[^0-9])20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?=$|[^0-9])/g, "$1 ")
    // Jam HH-MM-SS / HH.MM.SS / HH:MM:SS / HH_MM_SS
    .replace(/(^|[^0-9])(?:[01]\d|2[0-3])[-.:_][0-5]\d[-.:_][0-5]\d(?=$|[^0-9])/g, "$1 ")
    // Angka panjang >= 6 digit (timestamp / nomor seri file)
    .replace(/(^|[^0-9])\d{6,}(?=$|[^0-9])/g, "$1 ");
}

function isCameraClipCode(tok) {
  // Sony: C0365, C0012, DSC01234; Canon: MVI1234; GoPro: GX010234, GH010234; DJI: DJI0042
  return /^(?:DSC|MVI|IMG|VID|DJI|GOPR|PXL|GX|GH|GP)\d+$/i.test(tok);
}

function isValidBibCandidate(candidate, explicitBibTag = false) {
  if (!candidate) return false;
  if (IGNORED_PREFIX_WORDS.has(candidate)) return false;
  if (isCameraClipCode(candidate)) return false;
  if (/^\d{1,2}K$/i.test(candidate)) return false; // 5K, 10K, 21K, 42K
  if (/^KM\d+$/i.test(candidate)) return false; // KM5, KM10
  if (/^(202\d|19\d\d)$/.test(candidate)) return false; // Tahun

  // Jika setelah tag BIB-, terima 2-5 digit (mis. A2003, B45, 1042, 045)
  if (explicitBibTag) {
    return /^[A-Z]{0,2}\d{2,5}[A-Z]?$/.test(candidate);
  }

  // Tanpa tag BIB-, angka murni minimal 3 digit (atau 1-2 huruf + 2-5 digit) agar tidak salah tangkap bulan/hari/jam 2 digit
  return /^(?:[A-Z]{1,2}\d{2,5}[A-Z]?|\d{3,5}[A-Z]?)$/.test(candidate);
}

/**
 * Ekstrak daftar nomor BIB dari nama file video (mendukung 1-3+ BIB per file).
 * Contoh:
 *  - "C0365_BIB-A2003_2026-11-29_06-22-18.mp4" -> ["A2003"]
 *  - "C0365_BIB-A2003_B5678_2026-11-29_06-22-18.mp4" -> ["A2003", "B5678"]
 *  - "C0365_BIB-A2003-B5678_2026-11-29_06-22-18.mp4" -> ["A2003", "B5678"]
 *  - "A1234_B5678.mp4" -> ["A1234", "B5678"]
 *  - "C0365_A2003_2026-11-29_06-22-18.mp4" -> ["A2003"]
 */
export function extractBibsFromFilename(filename) {
  const base = String(filename || "")
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .trim();
  if (!base) return [];

  const cleaned = stripDateTimeFromName(base);
  const found = [];
  const seen = new Set();

  // 1. Prioritas utama: jika ada penanda eksplisit "BIB-" atau "BIB_" (format standar aplikasi desktop)
  //    Ambil hanya token BIB yang muncul SETELAH "BIB" sehingga prefix kamera seperti C0365 tidak ikut terindex!
  const bibAnchorMatch = cleaned.match(/(?:^|[^A-Za-z0-9])BIB[-_\s]+(.+)$/i);
  if (bibAnchorMatch && bibAnchorMatch[1]) {
    const afterBibTokens = bibAnchorMatch[1]
      .split(/[^A-Za-z0-9]+/)
      .map((t) => t.trim().toUpperCase())
      .filter(Boolean);

    for (const tok of afterBibTokens) {
      let cand = tok;
      if (/^BIB[A-Z]{0,2}\d{2,5}[A-Z]?$/.test(cand)) {
        cand = cand.slice(3);
      }
      if (isValidBibCandidate(cand, true)) {
        const norm = normalizeBibCode(cand);
        if (norm && !seen.has(norm)) {
          seen.add(norm);
          found.push(norm);
        }
      }
    }

    if (found.length > 0) {
      return found;
    }
  }

  // 2. Fallback (jika mode nama file tanpa label "BIB-"):
  //    Buang prefix klip kamera Sony di paling awal (misal "C0365_" di depan jika masih ada token BIB lain)
  const rawTokens = cleaned
    .split(/[^A-Za-z0-9]+/)
    .map((t) => t.trim().toUpperCase())
    .filter(Boolean);

  const hasSonyPrefix = rawTokens.length >= 2 && /^C\d{4,5}$/.test(rawTokens[0]);
  const tokens = hasSonyPrefix ? rawTokens.slice(1) : rawTokens;

  for (const tok of tokens) {
    let candidate = tok;
    if (/^BIB[A-Z]{0,2}\d{2,5}[A-Z]?$/.test(candidate)) {
      candidate = candidate.slice(3);
    }
    if (isValidBibCandidate(candidate, false)) {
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
  const m1 = s.match(/(?:^|[^0-9])([01]\d|2[0-3])[-.:]([0-5]\d)[-.:]([0-5]\d)(?:$|[^0-9])/);
  if (m1) return `${m1[1]}:${m1[2]}:${m1[3]}`;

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
