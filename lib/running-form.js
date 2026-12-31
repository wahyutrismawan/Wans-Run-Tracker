// Shared Running Form AI normalizer & manifest parser (Wans Preview Studio v1+)

export function normalizeRunningFormObj(rawForm) {
  if (!rawForm || typeof rawForm !== "object") return null;

  const numOrNull = (v, decimals = null) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    if (decimals === 0) return Math.round(n);
    if (typeof decimals === "number") {
      const f = Math.pow(10, decimals);
      return Math.round(n * f) / f;
    }
    return n;
  };

  const strOrEmpty = (v) => (v == null ? "" : String(v).trim());

  const winArr = Array.isArray(rawForm.win) && rawForm.win.length >= 2
    ? [numOrNull(rawForm.win[0], 2), numOrNull(rawForm.win[1], 2)].filter((x) => x !== null)
    : [];

  const tWinArr = Array.isArray(rawForm.t_win) && rawForm.t_win.length >= 2
    ? [numOrNull(rawForm.t_win[0], 0), numOrNull(rawForm.t_win[1], 0)].filter((x) => x !== null)
    : [];

  const normalized = {
    score: numOrNull(rawForm.score, 0),
    grade: strOrEmpty(rawForm.grade).toUpperCase(),
    view: strOrEmpty(rawForm.view).toLowerCase(),
    lean: numOrNull(rawForm.lean, 1),
    lean_score: numOrNull(rawForm.lean_score, 0),
    elbow: numOrNull(rawForm.elbow, 1),
    elbow_l: numOrNull(rawForm.elbow_l, 1),
    elbow_r: numOrNull(rawForm.elbow_r, 1),
    elbow_score: numOrNull(rawForm.elbow_score, 0),
    knee: numOrNull(rawForm.knee, 1),
    knee_min: numOrNull(rawForm.knee_min, 1),
    knee_max: numOrNull(rawForm.knee_max, 1),
    knee_l: numOrNull(rawForm.knee_l, 1),
    knee_r: numOrNull(rawForm.knee_r, 1),
    knee_score: numOrNull(rawForm.knee_score, 0),
    hip: numOrNull(rawForm.hip, 1),
    overstride: numOrNull(rawForm.overstride, 1),
    overstride_score: numOrNull(rawForm.overstride_score, 0),
    sh_sym: numOrNull(rawForm.sh_sym, 0),
    hip_sym: numOrNull(rawForm.hip_sym, 0),
    sym: numOrNull(rawForm.sym, 0),
    bounce: numOrNull(rawForm.bounce, 1),
    bounce_cm: numOrNull(rawForm.bounce_cm, 1),
    stab: numOrNull(rawForm.stab, 0),
    cadence_est: numOrNull(rawForm.cadence_est, 0),
    frames: numOrNull(rawForm.frames, 0),
    anchor: strOrEmpty(rawForm.anchor).toLowerCase(),
    win: winArr.length === 2 ? winArr : null,
    t_win: tWinArr.length === 2 ? tWinArr : null,
    runners_count: numOrNull(rawForm.runners_count, 0)
  };

  const hasAny = Object.values(normalized).some((v) => {
    if (Array.isArray(v)) return v.length > 0;
    return v !== null && v !== "";
  });

  return hasAny ? normalized : null;
}

function parseJsonObjectSafe(val) {
  if (!val) return null;
  if (typeof val === "object" && !Array.isArray(val)) return val;
  if (typeof val === "string") {
    const s = val.trim();
    if (!s || (!s.startsWith("{") && !s.startsWith("["))) return null;
    try {
      const parsed = JSON.parse(s);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function extractFormFromRow(row) {
  if (!row || typeof row !== "object") return null;

  const candidates = [];
  const heroMetrics = parseJsonObjectSafe(row.hero_metrics);
  if (heroMetrics) candidates.push(heroMetrics);

  const directForm = parseJsonObjectSafe(row.form);
  if (directForm) candidates.push(directForm);

  const formJson = parseJsonObjectSafe(row.form_json);
  if (formJson) candidates.push(formJson);

  const rawMeta = parseJsonObjectSafe(row.raw_meta);
  if (rawMeta) {
    const rmForm = parseJsonObjectSafe(rawMeta.form);
    if (rmForm) candidates.push(rmForm);

    const rmComment = parseJsonObjectSafe(rawMeta.comment);
    if (rmComment) {
      const cForm = parseJsonObjectSafe(rmComment.form);
      if (cForm) candidates.push(cForm);
    }
  }

  const topComment = parseJsonObjectSafe(row.comment);
  if (topComment) {
    const tcForm = parseJsonObjectSafe(topComment.form);
    if (tcForm) candidates.push(tcForm);
  }

  for (const cand of candidates) {
    const n = normalizeRunningFormObj(cand);
    if (n) return n;
  }

  if (rawMeta) {
    const nDirect = normalizeRunningFormObj(rawMeta);
    if (nDirect && (nDirect.score !== null || nDirect.grade || nDirect.cadence_est !== null)) {
      return nDirect;
    }
  }

  if (
    row.form_score != null ||
    row.form_grade ||
    row.form_cadence_est != null ||
    row.form_sym != null ||
    row.form_view
  ) {
    return normalizeRunningFormObj({
      score: row.form_score,
      grade: row.form_grade,
      view: row.form_view,
      cadence_est: row.form_cadence_est,
      sym: row.form_sym
    });
  }

  return null;
}

export function parseCsvLine(line) {
  const out = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

export function parseManifestCsvText(csvText) {
  const lines = String(csvText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];

  const headers = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const rows = [];

  for (let i = 1; i < lines.length; i += 1) {
    const cols = parseCsvLine(lines[i]);
    const rec = {};
    headers.forEach((h, idx) => {
      rec[h] = cols[idx] !== undefined ? cols[idx].trim() : "";
    });

    let formObj = null;
    const rawFormJson = rec.form_json || rec.form || "";
    if (rawFormJson) {
      try {
        formObj = normalizeRunningFormObj(JSON.parse(rawFormJson));
      } catch {}
    }
    if (!formObj) {
      formObj = normalizeRunningFormObj({
        score: rec.form_score ?? rec.score,
        grade: rec.form_grade ?? rec.grade,
        view: rec.form_view ?? rec.view,
        lean: rec.form_lean ?? rec.lean,
        lean_score: rec.lean_score,
        elbow: rec.form_elbow ?? rec.elbow,
        elbow_l: rec.elbow_l,
        elbow_r: rec.elbow_r,
        elbow_score: rec.elbow_score,
        knee: rec.form_knee ?? rec.knee,
        knee_min: rec.knee_min,
        knee_max: rec.knee_max,
        knee_l: rec.knee_l,
        knee_r: rec.knee_r,
        knee_score: rec.knee_score,
        hip: rec.hip,
        overstride: rec.overstride,
        overstride_score: rec.overstride_score,
        sh_sym: rec.sh_sym,
        hip_sym: rec.hip_sym,
        sym: rec.form_sym ?? rec.sym,
        bounce: rec.form_bounce ?? rec.bounce,
        stab: rec.form_stab ?? rec.stab,
        cadence_est: rec.form_cadence_est ?? rec.cadence_est ?? rec.cadence,
        frames: rec.frames,
        anchor: rec.anchor,
        runners_count: rec.runners_count
      });
    }

    const bibsRaw = rec.bibs || rec.all_bibs || rec.bib_code || "";
    const bibs = Array.isArray(bibsRaw)
      ? bibsRaw
      : String(bibsRaw)
          .split(/[\s,;|/]+/)
          .map((s) => s.trim())
          .filter(Boolean);

    rows.push({
      gdrive_file_id: rec.gdrive_file_id || rec.file_id || rec.id || "",
      file_name: rec.file_name || rec.filename || "",
      orig_name: rec.orig_name || rec.orig || rec.file_name || "",
      spot_name: rec.spot_name || rec.spot || "",
      event_name: rec.event_name || rec.event || "",
      captured_time: rec.captured_time || "",
      recorded_at: rec.recorded_at || null,
      duration_sec: rec.duration_sec !== "" && rec.duration_sec != null ? Number(rec.duration_sec) : null,
      lat: rec.lat !== "" && rec.lat != null ? Number(rec.lat) : null,
      lon: rec.lon !== "" && rec.lon != null ? Number(rec.lon) : null,
      bibs,
      form: formObj
    });
  }

  return rows;
}

export function parseIndexManifestPayload(payload) {
  if (!payload) return [];
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return parseIndexManifestPayload(JSON.parse(trimmed));
      } catch {
        return parseManifestCsvText(trimmed);
      }
    }
    return parseManifestCsvText(trimmed);
  }

  if (Array.isArray(payload)) {
    return payload.map((item) => ({
      ...item,
      form: extractFormFromRow(item)
    }));
  }

  if (typeof payload === "object") {
    if (Array.isArray(payload.items)) return parseIndexManifestPayload(payload.items);
    if (Array.isArray(payload.videos)) return parseIndexManifestPayload(payload.videos);
    if (Array.isArray(payload.entries)) return parseIndexManifestPayload(payload.entries);
    if (typeof payload.csv === "string") return parseManifestCsvText(payload.csv);
  }

  return [];
}

const GENERIC_ASSET_TOKENS = new Set([
  "normal", "slowmo", "slomo", "slow mo", "slow-mo", "slow_mo",
  "hires", "hi-res", "hi res", "highres", "high-res", "fullres", "full-res",
  "preview", "previews", "json", "form", "form json", "form analyzer",
  "video", "videos", "video normal", "video slowmo", "export", "exports",
  "output", "outputs", "1x", "0.5x", "0.4x", "0.25x", "50%", "raw"
]);

export function extractClipStem(rawName) {
  let base = String(rawName || "").trim();
  if (!base) return "";
  // Ambil nama file/folder saja jika berupa path
  base = base.split(/[\\/]/).pop() || base;
  // Buang ekstensi file (.mp4, .mov, .json, dll)
  base = base.replace(/\.[a-z0-9]{2,5}$/i, "").trim();
  if (!base) return "";

  // Buang suffix khusus Wans Preview Studio / Premiere Pro
  base = base
    .replace(/[\s_-]*form[\s_-]*analyzer$/i, "")
    .replace(/[\s_-]*(?:hires|hi[\s_-]?res|highres)[\s_-]*(?:normal|slowmo|slomo|1x)?$/i, "")
    .replace(/[\s_-]*(?:slowmo|slomo|slow[\s_-]*mo|normal|1x|0\.5x|0\.4x|0\.25x|50%|preview|export)$/i, "")
    .replace(/^[_.\-\s]+|[_.\-\s]+$/g, "")
    .trim();

  if (!base || GENERIC_ASSET_TOKENS.has(base.toLowerCase())) {
    return "";
  }

  // Jika berformat "{Kode}_{Event/BIB}_{Tanggal}_{Jam}" -> ambil elemen kode kamera di depan
  const camMatch = base.match(/^([A-Za-z]{1,6}[-_]?\d{3,8})(?:[\s_-].*)?$/);
  if (camMatch) {
    return camMatch[1].toUpperCase();
  }

  // Fallback: buang tanggal/jam lalu bersihkan pemisah di awal/akhir
  const noDate = base
    .replace(/[_.\-\s]*20\d{2}[-_.]?(?:0[1-9]|1[0-2])[-_.]?(?:0[1-9]|[12]\d|3[01])(?:[_.\-\s]*(?:[01]\d|2[0-3])[-.:_]?[0-5]\d[-.:_]?[0-5]\d)?/g, " ")
    .replace(/^[_.\-\s]+|[_.\-\s]+$/g, "")
    .trim();
  const camInClean = noDate.match(/\b([A-Za-z]{1,6}[-_]?\d{3,8})\b/);
  if (camInClean) {
    return camInClean[1].toUpperCase();
  }
  const firstToken = noDate.split(/[\s_]+/).filter(Boolean)[0] || noDate || base;
  const cleaned = firstToken.replace(/^[_.\-\s]+|[_.\-\s]+$/g, "");
  if (!cleaned || GENERIC_ASSET_TOKENS.has(cleaned.toLowerCase())) {
    return "";
  }
  return cleaned.toUpperCase();
}

export function resolveAssetCandidateStems(fileName, folderPath = "", rootFolderName = "") {
  const stems = [];
  const pushStem = (raw) => {
    const s = extractClipStem(raw);
    if (s && !stems.includes(s)) stems.push(s);
  };

  // 1. Cek dari nama file terlebih dahulu (mis. C0176_slowmo.mp4 -> C0176)
  pushStem(fileName);

  // 2. Cek dari subfolder terdalam tempat file berada (mis. Folder Hi-Res/C0176/Normal.mp4 -> C0176)
  const parts = String(folderPath || "")
    .split("/")
    .map((p) => p.trim())
    .filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (GENERIC_ASSET_TOKENS.has(parts[i].toLowerCase())) continue;
    pushStem(parts[i]);
  }

  // 3. Fallback: nama root folder jika user menempelkan link langsung ke folder 1 klip (mis. folder "C0176")
  if (rootFolderName && !GENERIC_ASSET_TOKENS.has(String(rootFolderName).trim().toLowerCase())) {
    pushStem(rootFolderName);
  }

  return stems;
}

export function isManifestJsonName(fileName) {
  const low = String(fileName || "").trim().toLowerCase();
  return low === "index_manifest.json" || low === "manifest.json";
}

export function classifyDriveAssetFile(fileName, folderPath = "", explicitRole = "") {
  const role = String(explicitRole || "").trim().toLowerCase();
  const name = String(fileName || "").trim();
  const lowName = name.toLowerCase();
  const lowPath = String(folderPath || "").toLowerCase();

  const isJson = lowName.endsWith(".json") && !isManifestJsonName(lowName);
  const isVideo = /\.(mp4|mov|m4v|mkv|webm)$/i.test(lowName);

  if (role === "form_json") {
    return isJson ? "form_json" : null;
  }
  if (role === "normal") {
    return isVideo ? "normal" : null;
  }
  if (role === "slowmo") {
    return isVideo ? "slowmo" : null;
  }

  // Mode auto-deteksi (1 folder Hi-Res dengan subfolder per nama asli file, atau file flat)
  if (isJson) {
    return "form_json";
  }
  if (isVideo) {
    if (
      /(?:slowmo|slomo|slow[\s_-]*mo|0\.5x|0\.4x|0\.25x|50%)/i.test(lowName) ||
      /(?:slowmo|slomo|slow[\s_-]*mo)/i.test(lowPath)
    ) {
      return "slowmo";
    }
    return "normal";
  }
  return null;
}

export function detectHiResSubfolderRole(folderPath = "", fileName = "") {
  const p = String(folderPath || "").toLowerCase();
  const n = String(fileName || "").toLowerCase();
  if (/(?:slowmo|slomo|slow[\s_-]*mo)/i.test(p) || /[_\s-](?:slowmo|slomo)(?:\.[a-z0-9]+)?$/i.test(n)) {
    return "slowmo";
  }
  if (/(?:hi[\s_-]?res|highres|normal[\s_-]?1x|full[\s_-]?res)/i.test(p) || /[_\s-](?:hires|hi-res|normal|1x)(?:\.[a-z0-9]+)?$/i.test(n)) {
    return "normal";
  }
  return null;
}

export function extractFormFromV2Payload(payload) {
  const obj = parseJsonObjectSafe(payload);
  if (!obj) return null;
  const hero = parseJsonObjectSafe(obj.hero_metrics) || (Array.isArray(obj.metrics) ? parseJsonObjectSafe(obj.metrics[0]) : null);
  const normalized = hero ? normalizeRunningFormObj(hero) : extractFormFromRow(obj);
  return {
    v: Number(obj.v || 1),
    stem: extractClipStem(obj.stem || obj.orig || ""),
    form: normalized,
    gps: obj.gps && typeof obj.gps === "object" ? obj.gps : null,
    bibs: Array.isArray(obj.bibs) ? obj.bibs : [],
    duration_sec: obj.duration_sec != null && Number.isFinite(Number(obj.duration_sec)) ? Number(obj.duration_sec) : null
  };
}
