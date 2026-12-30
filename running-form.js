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

export function extractFormFromRow(row) {
  if (!row || typeof row !== "object") return null;
  if (row.form && typeof row.form === "object") {
    const n = normalizeRunningFormObj(row.form);
    if (n) return n;
  }
  const rawMeta = row.raw_meta;
  if (rawMeta && typeof rawMeta === "object") {
    if (rawMeta.form && typeof rawMeta.form === "object") {
      const n = normalizeRunningFormObj(rawMeta.form);
      if (n) return n;
    }
    const nDirect = normalizeRunningFormObj(rawMeta);
    if (nDirect && (nDirect.score !== null || nDirect.grade || nDirect.cadence_est !== null)) {
      return nDirect;
    }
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
      form: normalizeRunningFormObj(item?.form || item?.raw_meta?.form || null)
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
