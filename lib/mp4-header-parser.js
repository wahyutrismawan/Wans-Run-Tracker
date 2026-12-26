import { normalizeBibCode } from "./bib-parser.js";

const MAC_EPOCH_OFFSET_SEC = 2082844800; // 1904-01-01 -> 1970-01-01

function readUint32BE(buf, off) {
  if (off + 4 > buf.length) return 0;
  return (
    ((buf[off] << 24) >>> 0) +
    ((buf[off + 1] << 16) >>> 0) +
    ((buf[off + 2] << 8) >>> 0) +
    (buf[off + 3] >>> 0)
  );
}

function readUint64BE(buf, off) {
  if (off + 8 > buf.length) return 0;
  const hi = readUint32BE(buf, off);
  const lo = readUint32BE(buf, off + 4);
  return hi * 4294967296 + lo;
}

function readFourCC(buf, off) {
  if (off + 4 > buf.length) return "";
  return String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
}

function decodeUtf8(buf, start, end) {
  const s = Math.max(0, start);
  const e = Math.min(buf.length, end);
  if (e <= s) return "";
  return Buffer.from(buf.subarray(s, e)).toString("utf8");
}

function isReasonableLatLon(lat, lon) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180 &&
    !(Math.abs(lat) < 0.0001 && Math.abs(lon) < 0.0001)
  );
}

/**
 * Parse ISO 6709 location string, e.g.:
 *   "-07.6079+110.2038+265.0/"
 *   "-6.2088+106.8456/"
 *   "+01.2834-103.8607/"
 */
export function parseIso6709Location(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const m = s.match(/([+-]\d{1,2}(?:\.\d+)?)([+-]\d{1,3}(?:\.\d+)?)([+-]\d+(?:\.\d+)?)?\/?/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  const alt = m[3] !== undefined ? Number(m[3]) : null;
  if (!isReasonableLatLon(lat, lon)) return null;
  return { lat, lon, alt: Number.isFinite(alt) ? alt : null };
}

function parseTimestampToIso(val) {
  if (val == null || val === "") return null;
  if (typeof val === "number" && Number.isFinite(val)) {
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) && d.getUTCFullYear() >= 2000 ? d.toISOString() : null;
  }
  const s = String(val).trim();
  if (!s) return null;
  // Support "YYYY-MM-DD HH:MM:SS" (assume WIB +07:00 if no timezone specified)
  const localMatch = s.match(/^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/);
  if (localMatch) {
    const d = new Date(`${localMatch[1]}T${localMatch[2]}+07:00`);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  const d = new Date(s);
  return Number.isFinite(d.getTime()) && d.getUTCFullYear() >= 2000 ? d.toISOString() : null;
}

function tryParseJsonPayload(rawText) {
  const s = String(rawText || "").trim();
  if (!s) return null;
  // Direct JSON
  if (s.startsWith("{") && s.endsWith("}")) {
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
    } catch {}
  }
  // Extract first balanced JSON object containing known Tauri metadata keys
  const startIdx = s.indexOf("{");
  if (startIdx < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startIdx; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        const candidate = s.slice(startIdx, i + 1);
        try {
          const obj = JSON.parse(candidate);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            return obj;
          }
        } catch {}
        break;
      }
    }
  }
  return null;
}

function iterateBoxes(buf, start, end, onBox) {
  let offset = start;
  const limit = Math.min(buf.length, end);
  while (offset + 8 <= limit) {
    let size = readUint32BE(buf, offset);
    const type = readFourCC(buf, offset + 4);
    let headerLen = 8;

    if (size === 1) {
      if (offset + 16 > limit) break;
      size = readUint64BE(buf, offset + 8);
      headerLen = 16;
    } else if (size === 0) {
      size = limit - offset;
    }

    if (size < headerLen) break;
    const boxEnd = Math.min(limit, offset + size);
    const dataStart = offset + headerLen;

    onBox({ type, start: offset, dataStart, end: boxEnd, fullSize: size, truncated: offset + size > limit });

    if (boxEnd <= offset) break;
    offset = boxEnd;
  }
}

function parseMvhdBox(buf, dataStart, end) {
  if (dataStart + 4 > end) return {};
  const version = buf[dataStart];
  let creationSec = 0;
  let timescale = 0;
  let duration = 0;

  if (version === 1) {
    if (dataStart + 36 > end) return {};
    creationSec = readUint64BE(buf, dataStart + 4);
    timescale = readUint32BE(buf, dataStart + 20);
    duration = readUint64BE(buf, dataStart + 24);
  } else {
    if (dataStart + 24 > end) return {};
    creationSec = readUint32BE(buf, dataStart + 4);
    timescale = readUint32BE(buf, dataStart + 12);
    duration = readUint32BE(buf, dataStart + 16);
  }

  let creation_time = null;
  if (creationSec > MAC_EPOCH_OFFSET_SEC) {
    const unixMs = (creationSec - MAC_EPOCH_OFFSET_SEC) * 1000;
    const d = new Date(unixMs);
    if (Number.isFinite(d.getTime()) && d.getUTCFullYear() >= 2000 && d.getUTCFullYear() <= 2100) {
      creation_time = d.toISOString();
    }
  }

  let duration_sec = null;
  if (timescale > 0 && duration > 0) {
    const sec = duration / timescale;
    if (Number.isFinite(sec) && sec > 0 && sec < 86400) {
      duration_sec = Math.round(sec * 100) / 100;
    }
  }

  return { creation_time, duration_sec };
}

function extractDataAtomStrings(buf, start, end) {
  const values = [];
  iterateBoxes(buf, start, end, (child) => {
    if (child.type === "data") {
      // data atom: 4-byte type indicator + 4-byte locale + payload
      const payloadStart = child.dataStart + 8;
      if (payloadStart < child.end) {
        const typeIndicator = readUint32BE(buf, child.dataStart);
        // UTF-8 (1) or UTF-16 (2) or implicit text (0)
        if (typeIndicator === 2) {
          // UTF-16BE
          const raw = buf.subarray(payloadStart, child.end);
          let out = "";
          for (let i = 0; i + 1 < raw.length; i += 2) {
            out += String.fromCharCode((raw[i] << 8) | raw[i + 1]);
          }
          values.push(out.replace(/\0+$/g, "").trim());
        } else {
          values.push(decodeUtf8(buf, payloadStart, child.end).replace(/\0+$/g, "").trim());
        }
      }
    }
  });
  return values.filter(Boolean);
}

function parseMetaContainer(buf, dataStart, end, out) {
  if (dataStart + 8 > end) return;

  // Detect whether `meta` is ISO FullBox (has 4-byte version+flags) or QuickTime container (starts directly with child box)
  const knownMetaChildren = new Set(["hdlr", "keys", "ilst", "mhdr", "free", "udta"]);
  const probeDirect = readFourCC(buf, dataStart + 4);
  const probeFullBox = readFourCC(buf, dataStart + 8);
  const childrenStart = knownMetaChildren.has(probeDirect) && !knownMetaChildren.has(probeFullBox)
    ? dataStart
    : dataStart + 4;

  const mdtaKeys = []; // 1-based index -> key name

  iterateBoxes(buf, childrenStart, end, (box) => {
    if (box.type === "keys") {
      // keys box: 4 bytes version/flags + 4 bytes entry_count + sequence of (4-byte size, 4-byte namespace, key string)
      if (box.dataStart + 8 <= box.end) {
        const entryCount = readUint32BE(buf, box.dataStart + 4);
        let p = box.dataStart + 8;
        for (let i = 0; i < entryCount && p + 8 <= box.end; i += 1) {
          const kSize = readUint32BE(buf, p);
          if (kSize < 8 || p + kSize > box.end) break;
          const kName = decodeUtf8(buf, p + 8, p + kSize).replace(/\0+$/g, "").trim();
          mdtaKeys.push(kName);
          p += kSize;
        }
      }
    } else if (box.type === "ilst") {
      iterateBoxes(buf, box.dataStart, box.end, (item) => {
        const vals = extractDataAtomStrings(buf, item.dataStart, item.end);
        if (vals.length === 0) return;

        // Check if item.type is a 1-based binary index into mdtaKeys
        const idx = readUint32BE(buf, item.start + 4);
        const mappedKey = idx >= 1 && idx <= mdtaKeys.length ? mdtaKeys[idx - 1] : item.type;
        const keyLower = String(mappedKey || "").toLowerCase();

        for (const v of vals) {
          if (
            item.type === "\xA9cmt" ||
            item.type === "\xA9des" ||
            item.type === "desc" ||
            keyLower.includes("comment") ||
            keyLower.includes("description")
          ) {
            if (!out.commentRaw) out.commentRaw = v;
            const parsedJson = tryParseJsonPayload(v);
            if (parsedJson) out.commentJson = { ...(out.commentJson || {}), ...parsedJson };
          } else if (
            item.type === "\xA9xyz" ||
            keyLower.includes("location.iso6709") ||
            keyLower.includes("location")
          ) {
            const loc = parseIso6709Location(v);
            if (loc) out.location = loc;
          } else if (
            item.type === "\xA9day" ||
            keyLower.includes("creationdate") ||
            keyLower.includes("creation_time")
          ) {
            const iso = parseTimestampToIso(v);
            if (iso) out.tagCreationTime = iso;
          }
        }
      });
    }
  });
}

function parseUdtaContainer(buf, dataStart, end, out) {
  iterateBoxes(buf, dataStart, end, (box) => {
    if (box.type === "meta") {
      parseMetaContainer(buf, box.dataStart, box.end, out);
    } else if (box.type === "\xA9xyz") {
      // QuickTime udta ©xyz: 2-byte len + 2-byte lang + string (or direct UTF-8)
      const txt1 = box.dataStart + 4 < box.end ? decodeUtf8(buf, box.dataStart + 4, box.end) : "";
      const txt2 = decodeUtf8(buf, box.dataStart, box.end);
      const loc = parseIso6709Location(txt1) || parseIso6709Location(txt2);
      if (loc) out.location = loc;
    } else if (box.type === "\xA9cmt" || box.type === "\xA9des" || box.type === "desc") {
      const txt1 = box.dataStart + 4 < box.end ? decodeUtf8(buf, box.dataStart + 4, box.end) : "";
      const txt2 = decodeUtf8(buf, box.dataStart, box.end);
      const raw = (txt1 || txt2).replace(/\0+$/g, "").trim();
      if (raw && !out.commentRaw) out.commentRaw = raw;
      const pj = tryParseJsonPayload(txt1) || tryParseJsonPayload(txt2);
      if (pj) out.commentJson = { ...(out.commentJson || {}), ...pj };
    } else if (box.type === "\xA9day") {
      const txt1 = box.dataStart + 4 < box.end ? decodeUtf8(buf, box.dataStart + 4, box.end) : "";
      const txt2 = decodeUtf8(buf, box.dataStart, box.end);
      const iso = parseTimestampToIso(txt1) || parseTimestampToIso(txt2);
      if (iso) out.tagCreationTime = iso;
    }
  });
}

function fallbackScanBufferForMetadata(buf, out) {
  // Safety net for custom/nested atoms or partially truncated faststart moov
  const text = Buffer.from(buf).toString("latin1");

  if (!out.commentJson) {
    // Look for JSON payload containing typical Tauri metadata keys: "orig", "bibs", "spot", "event"
    const jsonMarkers = ['{"event":', '{"orig":', '{"spot":', '{"bibs":', '{"t":', '{"lat":'];
    for (const marker of jsonMarkers) {
      const idx = text.indexOf(marker);
      if (idx >= 0) {
        const slice = Buffer.from(buf.subarray(idx, Math.min(buf.length, idx + 2048))).toString("utf8");
        const pj = tryParseJsonPayload(slice);
        if (pj) {
          out.commentJson = pj;
          if (!out.commentRaw) out.commentRaw = JSON.stringify(pj);
          break;
        }
      }
    }
  }

  if (!out.location) {
    const xyzIdx = text.indexOf("\xA9xyz");
    if (xyzIdx >= 0) {
      const slice = Buffer.from(buf.subarray(xyzIdx + 4, Math.min(buf.length, xyzIdx + 64))).toString("utf8");
      const loc = parseIso6709Location(slice);
      if (loc) out.location = loc;
    }
  }
}

/**
 * Ekstrak metadata dari 128 KB pertama (atau potongan moov) file MP4.
 * Mendukung:
 *  - mvhd (creation_time & duration_sec)
 *  - ISO 6709 location (©xyz / com.apple.quicktime.location.ISO6709)
 *  - Comment JSON Tauri ({ event, orig, spot, t, dur, bibs, lat, lon })
 */
export function parseMp4HeaderBuffer(inputBuffer) {
  const buf = Buffer.isBuffer(inputBuffer) ? inputBuffer : Buffer.from(inputBuffer || []);
  const out = {
    has_moov: false,
    mvhd: {},
    tagCreationTime: null,
    location: null,
    commentRaw: "",
    commentJson: null
  };

  if (buf.length < 16) {
    return {
      has_moov: false,
      creation_time: null,
      duration_sec: null,
      lat: null,
      lon: null,
      event: "",
      orig: "",
      spot: "",
      bibs: [],
      raw_meta: null
    };
  }

  iterateBoxes(buf, 0, buf.length, (topBox) => {
    if (topBox.type === "moov") {
      out.has_moov = true;
      iterateBoxes(buf, topBox.dataStart, topBox.end, (child) => {
        if (child.type === "mvhd") {
          out.mvhd = parseMvhdBox(buf, child.dataStart, child.end);
        } else if (child.type === "udta") {
          parseUdtaContainer(buf, child.dataStart, child.end, out);
        } else if (child.type === "meta") {
          parseMetaContainer(buf, child.dataStart, child.end, out);
        }
      });
    } else if (topBox.type === "meta") {
      parseMetaContainer(buf, topBox.dataStart, topBox.end, out);
    } else if (topBox.type === "udta") {
      parseUdtaContainer(buf, topBox.dataStart, topBox.end, out);
    }
  });

  // Fallback scan in case moov was truncated slightly past 128 KB boundary or nested oddly
  fallbackScanBufferForMetadata(buf, out);

  const cj = out.commentJson || {};

  // Normalize bibs from comment JSON (array or comma-separated string)
  let rawBibs = [];
  if (Array.isArray(cj.bibs)) {
    rawBibs = cj.bibs;
  } else if (typeof cj.bibs === "string") {
    rawBibs = cj.bibs.split(/[\s,;|/]+/);
  } else if (typeof cj.bib === "string" || typeof cj.bib === "number") {
    rawBibs = [String(cj.bib)];
  }
  const bibs = Array.from(
    new Set(rawBibs.map((b) => normalizeBibCode(b)).filter((b) => b.length >= 2))
  );

  const jsonLat = cj.lat !== undefined && cj.lat !== null && cj.lat !== "" ? Number(cj.lat) : null;
  const jsonLon =
    cj.lon !== undefined && cj.lon !== null && cj.lon !== ""
      ? Number(cj.lon)
      : cj.lng !== undefined && cj.lng !== null && cj.lng !== ""
        ? Number(cj.lng)
        : null;

  let finalLat = null;
  let finalLon = null;
  if (isReasonableLatLon(jsonLat, jsonLon)) {
    finalLat = jsonLat;
    finalLon = jsonLon;
  } else if (out.location && isReasonableLatLon(out.location.lat, out.location.lon)) {
    finalLat = out.location.lat;
    finalLon = out.location.lon;
  }

  const creation_time =
    parseTimestampToIso(cj.t || cj.time || cj.recorded_at || cj.creation_time) ||
    out.tagCreationTime ||
    out.mvhd.creation_time ||
    null;

  const jsonDur = Number(cj.dur ?? cj.duration ?? cj.duration_sec);
  const duration_sec =
    Number.isFinite(jsonDur) && jsonDur > 0 && jsonDur < 86400
      ? Math.round(jsonDur * 100) / 100
      : out.mvhd.duration_sec || null;

  const event = String(cj.event || "").trim().slice(0, 80);
  const orig = String(cj.orig || cj.orig_name || cj.original_name || "").trim().slice(0, 140);
  const spot = String(cj.spot || cj.spot_name || "").trim().slice(0, 100);

  const raw_meta = {
    has_moov: out.has_moov,
    source: out.commentJson ? "mp4_comment_json" : out.location || out.mvhd.creation_time ? "mp4_atoms" : "filename_only",
    ...(out.commentJson ? { comment: out.commentJson } : {}),
    ...(out.location ? { iso6709: out.location } : {}),
    ...(out.mvhd.creation_time ? { mvhd_creation_time: out.mvhd.creation_time } : {}),
    ...(out.mvhd.duration_sec ? { mvhd_duration_sec: out.mvhd.duration_sec } : {})
  };

  return {
    has_moov: out.has_moov,
    creation_time,
    duration_sec,
    lat: finalLat,
    lon: finalLon,
    event,
    orig,
    spot,
    bibs,
    raw_meta
  };
}
