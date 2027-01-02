import { createClient } from "@supabase/supabase-js";
import { cleanupInactiveRunners } from "../lib/cleanup.js";
import { isValidLatLng, resolveCoordsAndLabel } from "../lib/gmaps.js";
import { parseActivityFile } from "../lib/activity-parser.js";
import { getSocialLinks, saveSocialLinks, buildTelegramSocialRows } from "../lib/social-settings.js";
import { calcActiveElapsedSec, formatSecondsHMS, sendOverlayPngToTelegram } from "../lib/overlay-gen.js";
import { snapPointToRoadOrSidewalk, alignSegmentToRoad, haversineMeters } from "../lib/road-snap.js";
import {
  BROWSER_GPS_MSG_ID,
  isGuestRunnerId,
  generateGuestRunnerId,
  makeRunnerToken,
  verifyRunnerToken,
  parseSnapshotObj,
  preserveRunnerSnapMeta,
  findRunnerProfileByPin,
  hasReusableLiveLocation,
  findReusableLiveLocationForUser,
  fetchActiveEventRoutes
} from "../lib/live-auth.js";
import {
  notifyVideographersRunnerStartedLive,
  checkAndNotifyRunnerNearVideographer,
  checkAndNotifyVideographersRunnerNear,
  checkAndNotifyRunnersNearLiveVg
} from "../lib/proximity-alert.js";
import {
  extractGdriveId,
  normalizeBibCode,
  extractBibDigits,
  extractBibsFromFilename,
  extractTimeFromFilename,
  parseManualBibList
} from "../lib/bib-parser.js";
import {
  resolveDriveAuth,
  listDriveVideosRecursive,
  fetchAndParseDriveMp4Header,
  buildIndexedVideoRows,
  mapWithConcurrency
} from "../lib/gdrive-sync.js";
import {
  normalizeRunningFormObj,
  extractFormFromRow,
  parseIndexManifestPayload
} from "../lib/running-form.js";

// Self-contained Hi-Res & Form Analyzer v2 helpers (aman dari mismatch versi lib/running-form.js)
const GENERIC_ASSET_TOKENS_LOCAL = new Set([
  "normal", "slowmo", "slomo", "slow mo", "slow-mo", "slow_mo",
  "hires", "hi-res", "hi res", "highres", "high-res", "fullres", "full-res",
  "grading", "graded", "color", "rec709", "master", "final", "clean", "hd", "4k",
  "preview", "previews", "json", "form", "form json", "form analyzer",
  "video", "videos", "video normal", "video slowmo", "export", "exports",
  "output", "outputs", "1x", "0.5x", "0.4x", "0.25x", "50%", "40%", "raw"
]);

function expandCameraStemAliases(rawStem) {
  const s = String(rawStem || "").trim().toUpperCase();
  if (!s) return [];
  const out = [s];
  // Toleransi salah ketik huruf 'O' vs angka '0' pada kode kamera (misal: CO523 <-> C0523)
  const m = s.match(/^([A-Z]{1,4})([0-9O]{2,7})$/);
  if (m) {
    const pref = m[1];
    const dig = m[2].replace(/O/g, "0");
    const canon = `${pref}${dig}`;
    if (!out.includes(canon)) out.push(canon);
    if (pref.length >= 2 && pref.endsWith("O")) {
      const alt = `${pref.slice(0, -1)}0${dig}`;
      if (!out.includes(alt)) out.push(alt);
    }
    if (pref.length === 1 && dig.startsWith("0")) {
      const altO = `${pref}O${dig.slice(1)}`;
      if (!out.includes(altO)) out.push(altO);
    }
  }
  return out;
}

function extractClipStem(rawName) {
  let base = String(rawName || "").trim();
  if (!base) return "";
  base = base.split(/[\\/]/).pop() || base;
  base = base.replace(/\.[a-z0-9]{2,5}$/i, "").trim();
  if (!base) return "";
  base = base
    .replace(/[\s_-]*form[\s_-]*analyzer$/i, "")
    .replace(/[\s_-]*(?:hires|hi[\s_-]?res|highres)[\s_-]*(?:normal|slowmo|slomo|grading|graded|1x)?$/i, "")
    .replace(/[\s_-]*(?:slowmo|slomo|slow[\s_-]*mo|normal|grading|graded|color|rec709|master|final|1x|0\.5x|0\.4x|0\.25x|50%|40%|preview|export)$/i, "")
    .replace(/^[_.\-\s]+|[_.\-\s]+$/g, "")
    .trim();
  if (!base || GENERIC_ASSET_TOKENS_LOCAL.has(base.toLowerCase())) return "";
  const camMatch = base.match(/^([A-Za-z]{1,6}[-_]?[0-9Oo]{3,8})(?:[\s_-].*)?$/);
  if (camMatch) return camMatch[1].toUpperCase();
  const noDate = base
    .replace(/[_.\-\s]*20\d{2}[-_.]?(?:0[1-9]|1[0-2])[-_.]?(?:0[1-9]|[12]\d|3[01])(?:[_.\-\s]*(?:[01]\d|2[0-3])[-.:_]?[0-5]\d[-.:_]?[0-5]\d)?/g, " ")
    .replace(/^[_.\-\s]+|[_.\-\s]+$/g, "")
    .trim();
  const camInClean = noDate.match(/\b([A-Za-z]{1,6}[-_]?[0-9Oo]{3,8})\b/);
  if (camInClean) return camInClean[1].toUpperCase();
  const firstToken = noDate.split(/[\s_]+/).filter(Boolean)[0] || noDate || base;
  const cleaned = firstToken.replace(/^[_.\-\s]+|[_.\-\s]+$/g, "");
  if (!cleaned || GENERIC_ASSET_TOKENS_LOCAL.has(cleaned.toLowerCase())) return "";
  return cleaned.toUpperCase();
}

function resolveAssetCandidateStems(fileName, folderPath = "", rootFolderName = "") {
  const stems = [];
  const pushStem = (raw) => {
    const s = extractClipStem(raw);
    for (const al of expandCameraStemAliases(s)) {
      if (al && !stems.includes(al)) stems.push(al);
    }
  };
  pushStem(fileName);
  const parts = String(folderPath || "").split("/").map((p) => p.trim()).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (GENERIC_ASSET_TOKENS_LOCAL.has(parts[i].toLowerCase())) continue;
    pushStem(parts[i]);
  }
  if (rootFolderName && !GENERIC_ASSET_TOKENS_LOCAL.has(String(rootFolderName).trim().toLowerCase())) {
    pushStem(rootFolderName);
  }
  return stems;
}

function classifyDriveAssetFile(fileName, folderPath = "", explicitRole = "") {
  const role = String(explicitRole || "").trim().toLowerCase();
  const lowName = String(fileName || "").trim().toLowerCase();
  const lowPath = String(folderPath || "").toLowerCase();
  const isManifest = lowName === "index_manifest.json" || lowName === "manifest.json";
  const isJson = lowName.endsWith(".json") && !isManifest;
  const isVideo = /\.(mp4|mov|m4v|mkv|webm)$/i.test(lowName);
  if (role === "form_json") return isJson ? "form_json" : null;
  if (role === "normal") return isVideo ? "normal" : null;
  if (role === "slowmo") return isVideo ? "slowmo" : null;
  if (isJson) return "form_json";
  if (isVideo) {
    const slowRe = /(?:slowmo|slomo|slow[\s_-]*mo|0\.5x|0\.4x|0\.25x|50%|40%|25%|\b2x\b|2\.5x|\b4x\b|\bslow\b)/i;
    if (slowRe.test(lowName) || /(?:slowmo|slomo|slow[\s_-]*mo|\bslow\b)/i.test(lowPath)) {
      return "slowmo";
    }
    return "normal";
  }
  return null;
}

// Ambil SELURUH baris bib_videos untuk 1 event dengan paginasi 1000 baris/halaman (bypass limit default 1000 PostgREST!)
async function fetchAllEventVideoRows(supabase, eventId, selectCols = "*") {
  const all = [];
  const pageSize = 1000;
  for (let from = 0; from < 10000; from += pageSize) {
    const { data, error } = await supabase
      .from("bib_videos")
      .select(selectCols)
      .eq("event_id", eventId)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) return { data: all.length > 0 ? all : null, error };
    const rows = Array.isArray(data) ? data : [];
    all.push(...rows);
    if (rows.length < pageSize) break;
  }
  return { data: all, error: null };
}

// Resolusi cerdas bila dalam 1 subfolder klip (mis. C0176/) terdapat 2+ file video (Normal & Slowmo)
// Bahkan bila file slowmo tidak memakai kata kunci "slowmo", file lebih besar otomatis dikenali sebagai Slowmo!
function resolveBucketVideosSmart(bucket) {
  let normal = bucket.explicitNormal || null;
  let slowmo = bucket.explicitSlowmo || null;
  const pool = Array.isArray(bucket.autoVideos) ? bucket.autoVideos : [];
  if (pool.length === 0) return { normal, slowmo };

  const slowRe = /(?:slowmo|slomo|slow[\s_-]*mo|0\.5x|0\.4x|0\.25x|50%|40%|25%|\b2x\b|2\.5x|\b4x\b|\bslow\b)/i;
  const normRe = /(?:normal|grading|graded|color|rec709|master|final|clean|\b1x\b|realtime|real[\s_-]*time|asli|original)/i;

  const taggedSlow = [];
  const taggedNorm = [];
  const untagged = [];

  for (const f of pool) {
    const hay = `${f.name || ""} ${f.folderPath || ""}`;
    if (slowRe.test(hay)) taggedSlow.push(f);
    else if (normRe.test(hay)) taggedNorm.push(f);
    else untagged.push(f);
  }

  if (!slowmo && taggedSlow.length > 0) slowmo = taggedSlow[0];
  if (!normal && taggedNorm.length > 0) normal = taggedNorm[0];

  const remaining = [
    ...taggedNorm.filter((f) => f !== normal),
    ...taggedSlow.filter((f) => f !== slowmo),
    ...untagged
  ];

  if (!normal && !slowmo && remaining.length >= 2) {
    // 2+ video tanpa label eksplisit di folder klip yang sama: urutkan berdasarkan ukuran file (kecil = Normal 1x, besar = Slowmo durasi panjang)
    const sorted = remaining.slice().sort((a, b) => (Number(a.size || 0) - Number(b.size || 0)));
    normal = sorted[0];
    slowmo = sorted[sorted.length - 1];
  } else {
    if (!normal && remaining.length > 0) {
      const pick = remaining.find((f) => !slowmo || f.id !== slowmo.id);
      if (pick) normal = pick;
    }
    if (!slowmo && remaining.length > 0) {
      const pick = remaining.find((f) => !normal || f.id !== normal.id);
      if (pick) slowmo = pick;
    }
  }

  return { normal, slowmo };
}

function detectHiResSubfolderRole(folderPath = "", fileName = "") {
  const p = String(folderPath || "").toLowerCase();
  const n = String(fileName || "").toLowerCase();
  if (/(?:slowmo|slomo|slow[\s_-]*mo)/i.test(p) || /[_\s-](?:slowmo|slomo)(?:\.[a-z0-9]+)?$/i.test(n)) {
    return "slowmo";
  }
  if (/(?:hi[\s_-]?res|highres|normal[\s_-]?1x|full[\s_-]?res)/i.test(p) || /[_\s-](?:hires|hi-res|normal|grading|graded|1x)(?:\.[a-z0-9]+)?$/i.test(n)) {
    return "normal";
  }
  return null;
}

// Ekstrak hero_metrics & stem dari 32 KB awal file _Form Analyzer.json (tidak perlu download array tracks jutaan byte!)
function extractHeroFromPartialV2Json(rawChunk) {
  const txt = String(rawChunk || "");
  if (!txt) return null;
  // Coba JSON.parse langsung bila chunk utuh (file kecil)
  if (txt.trim().startsWith("{") && txt.trim().endsWith("}")) {
    try {
      const full = JSON.parse(txt);
      const hero = (full?.hero_metrics && typeof full.hero_metrics === "object")
        ? full.hero_metrics
        : (Array.isArray(full?.metrics) && full.metrics[0] && typeof full.metrics[0] === "object")
          ? full.metrics[0]
          : null;
      const form = hero ? normalizeRunningFormObj(hero) : extractFormFromRow(full);
      return { stem: extractClipStem(full?.stem || full?.orig || ""), form };
    } catch {}
  }

  let stem = "";
  const mStem = txt.match(/"stem"\s*:\s*"([^"]+)"/) || txt.match(/"orig"\s*:\s*"([^"]+)"/);
  if (mStem) stem = extractClipStem(mStem[1]);

  let form = null;
  const heroKeyIdx = txt.indexOf('"hero_metrics"');
  if (heroKeyIdx !== -1) {
    const braceStart = txt.indexOf("{", heroKeyIdx);
    if (braceStart !== -1) {
      let depth = 0;
      let inStr = false;
      let esc = false;
      let braceEnd = -1;
      for (let i = braceStart; i < txt.length; i += 1) {
        const ch = txt[i];
        if (inStr) {
          if (esc) { esc = false; continue; }
          if (ch === "\\") { esc = true; continue; }
          if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) { braceEnd = i; break; }
        }
      }
      if (braceEnd !== -1) {
        try {
          const heroObj = JSON.parse(txt.slice(braceStart, braceEnd + 1));
          form = normalizeRunningFormObj(heroObj);
        } catch {}
      }
    }
  }
  return (stem || form) ? { stem, form } : null;
}

function parseGoogleDriveErrorDetail(rawText, status) {
  let reason = "";
  let message = "";
  try {
    const obj = JSON.parse(String(rawText || ""));
    reason = String(obj?.error?.errors?.[0]?.reason || obj?.error?.status || "").trim();
    message = String(obj?.error?.message || "").trim();
  } catch {}
  if (reason && message) return `HTTP ${status} (${reason}: ${message.slice(0, 120)})`;
  if (message) return `HTTP ${status} (${message.slice(0, 120)})`;
  return `HTTP ${status}`;
}

function buildPublicConfirmUrlFromHtml(htmlText, fileId) {
  const html = String(htmlText || "");
  if (!html) return null;
  // Ekstrak action + hidden input dari form virus-scan warning Google Drive (usercontent)
  const formMatch = html.match(/<form[^>]+id=["']download-form["'][^>]+action=["']([^"']+)["'][^>]*>([\s\S]*?)<\/form>/i);
  if (formMatch) {
    const actionUrl = formMatch[1].replace(/&amp;/g, "&");
    const inner = formMatch[2];
    try {
      const u = new URL(actionUrl);
      const inputRe = /<input[^>]+type=["']hidden["'][^>]*>/gi;
      let m;
      while ((m = inputRe.exec(inner)) !== null) {
        const tag = m[0];
        const nameM = tag.match(/name=["']([^"']+)["']/i);
        const valM = tag.match(/value=["']([^"']*)["']/i);
        if (nameM && valM) {
          u.searchParams.set(nameM[1], valM[1]);
        }
      }
      if (!u.searchParams.has("id")) u.searchParams.set("id", fileId);
      return u.toString();
    } catch {}
  }
  const uuidM = html.match(/name=["']uuid["'][^>]+value=["']([^"']+)["']/i) || html.match(/uuid=([A-Za-z0-9_-]+)/i);
  if (uuidM) {
    return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t&uuid=${encodeURIComponent(uuidM[1])}`;
  }
  return null;
}

// Resilient Drive Media Fetcher:
// 1) Drive API v3 alt=media + acknowledgeAbuse=true
// 2) Fallback otomatis ke Public Direct CDN (drive.usercontent.google.com) saat 401/403/404/429/5xx
//    termasuk auto-bypass halaman konfirmasi virus-scan untuk file Hi-Res besar!
async function fetchDriveMediaResilient(fileId, auth, opts = {}) {
  const rangeHeader = opts.range || "";
  const timeoutMs = Number(opts.timeoutMs || 15000);
  const expectType = opts.expectType || "any"; // "video" | "json" | "any"
  const browserUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

  const isHtmlContentType = (ct) => {
    const c = String(ct || "").toLowerCase();
    return c.includes("text/html") || c.includes("application/xhtml");
  };

  let apiErrDetail = "";

  // ---- Attempt 1: Google Drive API v3 alt=media (dengan acknowledgeAbuse=true) ----
  if (auth) {
    const mediaUrl = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`);
    mediaUrl.searchParams.set("alt", "media");
    mediaUrl.searchParams.set("supportsAllDrives", "true");
    mediaUrl.searchParams.set("acknowledgeAbuse", "true");

    const headers = {};
    if (rangeHeader) headers.Range = rangeHeader;
    if (auth.mode === "service_account" && auth.accessToken) {
      headers.Authorization = `Bearer ${auth.accessToken}`;
    } else if (auth.apiKey) {
      mediaUrl.searchParams.set("key", auth.apiKey);
    }

    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), Math.min(timeoutMs, 10000));
    try {
      const resp = await fetch(mediaUrl.toString(), { method: "GET", headers, signal: ctrl.signal });
      clearTimeout(t);
      if (resp.status === 416) {
        return { ok: false, status: 416, resp, source: "api" };
      }
      if ((resp.ok || resp.status === 206) && !isHtmlContentType(resp.headers.get("content-type"))) {
        return { ok: true, status: resp.status, resp, source: "api" };
      }
      const errTxt = await resp.text().catch(() => "");
      apiErrDetail = parseGoogleDriveErrorDetail(errTxt, resp.status);
    } catch (e) {
      clearTimeout(t);
      apiErrDetail = e?.message || "Drive API timeout";
    }
  }

  // ---- Attempt 2: Public Direct Download CDN (drive.usercontent.google.com) ----
  const publicUrls = [
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
    `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}&confirm=t`
  ];

  for (const pubUrl of publicUrls) {
    const headers = { "User-Agent": browserUa };
    if (rangeHeader) headers.Range = rangeHeader;

    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), Math.min(timeoutMs, 10000));
    try {
      let resp = await fetch(pubUrl, {
        method: "GET",
        headers,
        redirect: "follow",
        signal: ctrl.signal
      });
      clearTimeout(t);

      if (resp.status === 416) {
        return { ok: false, status: 416, resp, source: "public" };
      }

      const ct = String(resp.headers.get("content-type") || "").toLowerCase();

      // Jika Drive menampilkan halaman HTML virus-scan warning untuk file besar -> parse form confirm & retry!
      if (resp.ok && isHtmlContentType(ct)) {
        const htmlTxt = await resp.text().catch(() => "");
        const confirmUrl = buildPublicConfirmUrlFromHtml(htmlTxt, fileId);
        if (confirmUrl) {
          const ctrl2 = new AbortController();
          const t2 = setTimeout(() => ctrl2.abort(), Math.min(timeoutMs, 10000));
          try {
            const resp2 = await fetch(confirmUrl, {
              method: "GET",
              headers,
              redirect: "follow",
              signal: ctrl2.signal
            });
            clearTimeout(t2);
            const ct2 = String(resp2.headers.get("content-type") || "").toLowerCase();
            if ((resp2.ok || resp2.status === 206) && !isHtmlContentType(ct2)) {
              return { ok: true, status: resp2.status, resp: resp2, source: "public_confirm" };
            }
          } catch {
            clearTimeout(t2);
          }
        }
        continue;
      }

      if (resp.ok || resp.status === 206) {
        if (expectType === "video" && ct.startsWith("text/")) continue;
        return { ok: true, status: resp.status, resp, source: "public" };
      }
    } catch {
      clearTimeout(t);
    }
  }

  return {
    ok: false,
    status: 403,
    source: "failed",
    error: apiErrDetail || "HTTP 403 (File tidak bisa diunduh — pastikan izin folder Drive = Siapa saja yang memiliki link / Pelihat)"
  };
}

async function fetchDriveJsonHeroFast(fileId, auth, timeoutMs = 4500) {
  const res = await fetchDriveMediaResilient(fileId, auth, {
    range: "bytes=0-32767",
    timeoutMs,
    expectType: "json"
  });
  if (!res.ok || !res.resp) return null;
  try {
    const txt = await res.resp.text();
    if (!txt || txt.trim().startsWith("<")) return null;
    return extractHeroFromPartialV2Json(txt);
  } catch {
    return null;
  }
}

let cachedBotUsername = null;
let lastBotCheckMs = 0;

function getWibDateStr() {
  const now = new Date();
  const wib = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  return wib.toISOString().slice(0, 10);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function normalizeUrlKey(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    const cleanPath = u.pathname.replace(/\/+$/, "");
    return `${u.hostname.toLowerCase()}${cleanPath}${u.search}`;
  } catch {
    return s.toLowerCase().replace(/\/+$/, "");
  }
}

function parseJsonBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body;
}

function getSupabaseAdmin() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !supabaseSecretKey) {
    return null;
  }
  return createClient(supabaseUrl, supabaseSecretKey, {
    auth: { persistSession: false }
  });
}

async function verifyVgToken(supabase, token) {
  if (!token) return null;
  const { data } = await supabase
    .from("videographer_auth")
    .select("telegram_id, access_token")
    .eq("access_token", token)
    .maybeSingle();
  return data || null;
}

async function getBotUsername() {
  if (process.env.TELEGRAM_BOT_USERNAME) {
    return process.env.TELEGRAM_BOT_USERNAME.replace(/^@/, "").trim();
  }
  if (cachedBotUsername && Date.now() - lastBotCheckMs < 3600000) {
    return cachedBotUsername;
  }
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const resp = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      signal: controller.signal
    });
    clearTimeout(timer);
    const json = await resp.json();
    if (json?.ok && json?.result?.username) {
      cachedBotUsername = String(json.result.username).trim();
      lastBotCheckMs = Date.now();
      return cachedBotUsername;
    }
  } catch (err) {
    console.error("getBotUsername error:", err?.message || err);
  }
  return cachedBotUsername;
}

function formatKmPrefix(rawKm) {
  const s = String(rawKm || "").trim();
  if (!s) return "";
  if (/^km\b/i.test(s)) {
    return s.replace(/^km\s*/i, "KM ").trim().slice(0, 20);
  }
  if (/^\d+([.,]\d+)?$/.test(s)) {
    return `KM ${s.replace(",", ".")}`;
  }
  return s.slice(0, 20);
}

function buildSpotLabel(kmRaw, placeRaw, autoLabel, fallbackLabel) {
  const kmPart = formatKmPrefix(kmRaw);
  const placePart = String(placeRaw || "").trim().slice(0, 50);

  let finalLabel = "";
  if (kmPart && placePart) {
    finalLabel = `${kmPart} · ${placePart}`;
  } else if (kmPart) {
    finalLabel = autoLabel ? `${kmPart} · ${autoLabel}` : kmPart;
  } else if (placePart) {
    finalLabel = placePart;
  } else if (autoLabel) {
    finalLabel = autoLabel;
  } else {
    finalLabel = fallbackLabel;
  }
  return finalLabel.slice(0, 68);
}

async function uploadPhotoViaTelegram(chatId, dataUrl, captionText = "📸 Foto outfit diperbarui langsung dari website.") {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !chatId || !dataUrl) return null;

  const match = String(dataUrl).match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) return null;

  const mime = match[1].toLowerCase() === "image/jpg" ? "image/jpeg" : match[1].toLowerCase();
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  const buffer = Buffer.from(match[2], "base64");

  if (buffer.length === 0 || buffer.length > 4 * 1024 * 1024) {
    throw new Error("Ukuran foto terlalu besar (maksimal 4MB).");
  }

  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("disable_notification", "true");
  form.append("caption", captionText);
  form.append("photo", new Blob([buffer], { type: mime }), `outfit.${ext}`);

  const resp = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: "POST",
    body: form
  });
  const json = await resp.json().catch(() => null);
  if (!json?.ok || !Array.isArray(json.result?.photo) || json.result.photo.length === 0) {
    throw new Error(json?.description || "Gagal mengunggah foto ke server Telegram.");
  }

  return json.result.photo[json.result.photo.length - 1].file_id;
}

async function notifyVideographersTelegram(supabase, report) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;

  try {
    const { data: vgs } = await supabase
      .from("videographer_auth")
      .select("telegram_id")
      .limit(10);

    if (!Array.isArray(vgs) || vgs.length === 0) return;

    const text = [
      "<b>🚩 Laporan Anggota Komunitas Baru</b>",
      "",
      `• <b>Pelari Dilaporkan:</b> ${escapeHtml(report.reported_name)}${report.reported_bib ? ` (#${escapeHtml(report.reported_bib)})` : ""}`,
      `• <b>Komunitas:</b> ${escapeHtml(report.community)}`,
      `• <b>Pelapor:</b> ${escapeHtml(report.reporter_name || "Anggota Komunitas")}`,
      ...(report.reason ? [`• <b>Alasan:</b> <i>"${escapeHtml(report.reason)}"</i>`] : []),
      "",
      "Kamu bisa langsung mengeluarkan pelari ini dari komunitas lewat tombol di bawah atau dari Web Videografer:"
    ].join("\n");

    const replyMarkup = {
      inline_keyboard: [
        [
          { text: "🚫 Keluarkan dari Komunitas", callback_data: `vg_kick_comm_${report.id}` },
          { text: "✕ Abaikan", callback_data: `vg_dismiss_comm_${report.id}` }
        ]
      ]
    };

    for (const vg of vgs) {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: vg.telegram_id,
          text,
          parse_mode: "HTML",
          reply_markup: replyMarkup
        })
      }).catch(() => null);
    }
  } catch (err) {
    console.error("notifyVideographersTelegram error:", err);
  }
}

async function notifyRunnerCommunityRemoved(telegramId, oldCommunity) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !telegramId || isGuestRunnerId(telegramId)) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: telegramId,
        text: `ℹ️ Status komunitas <b>${escapeHtml(oldCommunity)}</b> pada profil kamu telah dihapus oleh videografer/admin. Kamu tetap bisa melakukan live tracking seperti biasa.`,
        parse_mode: "HTML"
      })
    });
  } catch {
    // silent fail
  }
}

function getAppBaseUrlFromReq(req) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, "");
  const host = req?.headers?.["x-forwarded-host"] || req?.headers?.host;
  if (host) {
    const proto = req?.headers?.["x-forwarded-proto"] || "https";
    return `${proto}://${host}`.replace(/\/+$/, "");
  }
  return "https://wans-run-tracker.vercel.app";
}

function sanitizeGuestPhotoDataUrl(raw) {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (!/^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(s)) return "";
  if (s.length > 220000) {
    throw new Error("Ukuran foto sementara terlalu besar (kompresi gagal). Coba pilih foto lain.");
  }
  return s;
}

function formatPaceStr(secPerKm) {
  if (!secPerKm || !Number.isFinite(secPerKm) || secPerKm <= 0 || secPerKm > 3600) {
    return "--:-- /km";
  }
  const mins = Math.floor(secPerKm / 60);
  const secs = Math.round(secPerKm % 60);
  if (secs === 60) return `${mins + 1}:00 /km`;
  return `${mins}:${String(secs).padStart(2, "0")} /km`;
}

async function sendTgHtmlMessage(chatId, text, replyMarkup = null) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !chatId || isGuestRunnerId(chatId)) return false;
  try {
    const payload = {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true
    };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    const resp = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const j = await resp.json().catch(() => null);
    return Boolean(j?.ok);
  } catch {
    return false;
  }
}

async function touchLastTrackPoint(supabase, tableName, telegramId, nowIso) {
  try {
    const { data: latest } = await supabase
      .from(tableName)
      .select("id")
      .eq("telegram_id", telegramId)
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (latest?.id) {
      await supabase.from(tableName).update({ recorded_at: nowIso }).eq("id", latest.id);
    }
  } catch {
    // silent fail
  }
}

async function notifyRunnerDeletedByVg(telegramId, runnerRow, snapshot) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !telegramId || isGuestRunnerId(telegramId)) return;

  const hasRunData = Boolean(
    snapshot && (Number(snapshot.total_distance_m || 0) > 0 || Number(snapshot.elapsed_sec || 0) > 0)
  );
  const km = ((Number(snapshot?.total_distance_m) || 0) / 1000).toFixed(2);
  const timeStr = formatSecondsHMS(Number(snapshot?.elapsed_sec || 0));
  const hasLiveLoc = Boolean(snapshot?.session_msg_id);

  const lines = [
    "<b>ℹ️ Sesi Live Tracking Kamu Dihentikan dari Peta oleh Videografer</b>",
    "",
    ...(hasRunData
      ? [
          `📏 Jarak terakhir tersimpan: <b>${km} km</b>`,
          `⏱️ Time terakhir tersimpan: <b>${timeStr}</b>`,
          ""
        ]
      : []),
    "Pilih tindakan selanjutnya di bawah ini:",
    "• <b>🙋 Minta ke Videografer Lanjut Tracking</b> — kirim notifikasi ke videografer untuk mengaktifkan kembali tracking kamu",
    ...(hasRunData
      ? ["• <b>▶️ Lanjutkan / 🔄 Ulang Baru</b> — sambung langsung atau mulai ulang dari 0.00 km"]
      : ["• <b>🔄 Ulang Tracking dari Awal</b> — mulai ulang pencatatan dari 0.00 km"]),
    "• <b>🛑 Stop &amp; Selesai</b> — akhiri lari, dapatkan Overlay PNG &amp; tombol Search by BIB",
    ...(hasLiveLoc
      ? [
          "",
          "<i>⚡ Jika Live Location Telegram kamu masih aktif, pelacakan langsung tersambung otomatis tanpa share Live Location ulang!</i>"
        ]
      : [])
  ];

  const kb = [
    [{ text: "🙋 Minta ke Videografer Lanjut Tracking", callback_data: "runner_req_vg_continue" }]
  ];
  if (hasRunData) {
    kb.push([
      { text: `▶️ Lanjutkan (${km} km)`, callback_data: "runner_continue_last" },
      { text: "🔄 Ulang Baru", callback_data: "runner_restart_fresh" }
    ]);
  } else {
    kb.push([{ text: "🔄 Ulang Tracking dari Awal", callback_data: "runner_restart_fresh" }]);
  }
  kb.push([{ text: "🛑 Stop & Selesai (Overlay + BIB)", callback_data: "runner_stop_from_snap" }]);
  kb.push([{ text: "🏠 Menu Utama", callback_data: "menu_runner" }]);

  await sendTgHtmlMessage(telegramId, lines.join("\n"), { inline_keyboard: kb });
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const route = String(req.query?.route || "").trim().toLowerCase();
  const bypassEdgeCache = String(req.query?.nocache || "").trim() === "1";

  const setPublicEdgeCache = (sMaxAge = 30, swr = 120, browserMaxAge = 15) => {
    if (bypassEdgeCache || req.method !== "GET") {
      res.setHeader("Cache-Control", "no-store");
      return;
    }
    res.setHeader(
      "Cache-Control",
      `public, max-age=${browserMaxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`
    );
  };

  try {
    // =========================================================================
    // 1. CONFIG (GET)
    // =========================================================================
    if (route === "config") {
      const supabaseUrl = process.env.SUPABASE_URL;
      const supabaseKey = process.env.SUPABASE_PUBLISHABLE_KEY;
      if (!supabaseUrl || !supabaseKey) {
        return res.status(500).json({
          error: "Environment variables SUPABASE_URL atau SUPABASE_PUBLISHABLE_KEY belum diatur di Vercel."
        });
      }
      const supabaseOpt = getSupabaseAdmin();
      const [botUsername, socialLinks] = await Promise.all([
        getBotUsername(),
        getSocialLinks(supabaseOpt)
      ]);
      setPublicEdgeCache(60, 300, 30);
      const drivePublicApiKey = String(
        process.env.GOOGLE_DRIVE_PUBLIC_API_KEY || process.env.GOOGLE_DRIVE_API_KEY || ""
      ).trim();
      return res.status(200).json({
        supabaseUrl,
        supabaseKey,
        botUsername: botUsername || null,
        socialLinks,
        drivePublicApiKey: drivePublicApiKey || null,
        version: "17.8"
      });
    }

    const supabase = getSupabaseAdmin();
    if (!supabase) {
      return res.status(500).json({
        error: "Konfigurasi SUPABASE_URL / SUPABASE_SECRET_KEY belum lengkap di Vercel."
      });
    }

    // =========================================================================
    // 2. VIEWER PROFILE (GET)
    // =========================================================================
    if (route === "viewer") {
      const uid = Number(req.query?.uid);
      if (!uid || !Number.isFinite(uid)) {
        return res.status(200).json({ profile: null });
      }
      const { data: profile } = await supabase
        .from("runner_profiles")
        .select("telegram_id, name, bib, category, community, gender")
        .eq("telegram_id", uid)
        .maybeSingle();
      return res.status(200).json({ profile: profile || null });
    }

    // =========================================================================
    // 3. CLEANUP INACTIVE / EXPIRED RUNNERS & VIDEOGRAPHERS (POST/GET)
    // =========================================================================
    if (route === "cleanup") {
      const result = await cleanupInactiveRunners(supabase);
      return res.status(200).json({ ok: !result.error, removed: result.removed });
    }

    // =========================================================================
    // 4. VIDEOGRAPHER LOGIN (PIN / TOKEN)
    // =========================================================================
    if (route === "vg-auth") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const body = parseJsonBody(req);
      const pin = typeof body?.pin === "string" ? body.pin.trim() : "";
      const token = typeof body?.token === "string" ? body.token.trim() : "";

      if (!pin && !token) {
        return res.status(400).json({ error: "Masukkan PIN untuk login." });
      }

      let authRow = null;
      if (token) {
        const { data, error } = await supabase
          .from("videographer_auth")
          .select("telegram_id, access_token, login_pin")
          .eq("access_token", token)
          .maybeSingle();
        if (error) return res.status(500).json({ error: "Gagal memverifikasi akses.", detail: error.message });
        authRow = data;
      } else {
        if (!/^\d{6}$/.test(pin)) {
          return res.status(400).json({ error: "PIN harus terdiri dari 6 digit angka." });
        }
        const { data, error } = await supabase
          .from("videographer_auth")
          .select("telegram_id, access_token, login_pin")
          .eq("login_pin", pin)
          .limit(1)
          .maybeSingle();
        if (error) return res.status(500).json({ error: "Gagal memeriksa PIN.", detail: error.message });
        authRow = data;
      }

      if (!authRow) {
        return res.status(401).json({
          error: token
            ? "Sesi login tidak valid atau kedaluwarsa. Silakan login ulang."
            : "PIN salah atau belum terdaftar."
        });
      }

      const { data: vg } = await supabase
        .from("videographers")
        .select("*")
        .eq("telegram_id", authRow.telegram_id)
        .maybeSingle();

      return res.status(200).json({
        ok: true,
        token: authRow.access_token,
        videographer: vg || {
          telegram_id: authRow.telegram_id,
          name: "Videografer",
          is_standby: false
        }
      });
    }

    // =========================================================================
    // 5. REPORT COMMUNITY IMPOSTOR (RUNNERS -> PUBLIC POST)
    // =========================================================================
    if (route === "report-community") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const body = parseJsonBody(req);
      const reportedId = Number(body?.reported_telegram_id);
      const reporterId = body?.reporter_telegram_id ? Number(body.reporter_telegram_id) : null;
      const reason = String(body?.reason || "").trim().slice(0, 200);

      if (!reportedId || !Number.isFinite(reportedId)) {
        return res.status(400).json({ error: "ID pelari yang dilaporkan tidak valid." });
      }
      if (reporterId && reportedId === reporterId) {
        return res.status(400).json({ error: "Kamu tidak bisa melaporkan dirimu sendiri." });
      }

      const [{ data: targetRunner }, { data: targetProfile }, { data: reporterProfile }] = await Promise.all([
        supabase.from("runners").select("telegram_id, name, bib, community").eq("telegram_id", reportedId).maybeSingle(),
        supabase.from("runner_profiles").select("telegram_id, name, bib, community").eq("telegram_id", reportedId).maybeSingle(),
        reporterId
          ? supabase.from("runner_profiles").select("telegram_id, name, community").eq("telegram_id", reporterId).maybeSingle()
          : Promise.resolve({ data: null })
      ]);

      const target = targetRunner || targetProfile;
      if (!target || !String(target.community || "").trim()) {
        return res.status(404).json({ error: "Pelari ini sudah tidak terdaftar di komunitas mana pun." });
      }

      const community = String(target.community).trim();

      if (reporterId) {
        const { data: dup } = await supabase
          .from("community_reports")
          .select("id")
          .eq("reported_telegram_id", reportedId)
          .eq("reporter_telegram_id", reporterId)
          .eq("status", "pending")
          .maybeSingle();

        if (dup) {
          return res.status(200).json({
            ok: true,
            duplicate: true,
            message: "Laporan kamu sebelumnya untuk pelari ini sudah diterima dan menunggu tinjauan videografer."
          });
        }
      }

      const { data: inserted, error: insErr } = await supabase
        .from("community_reports")
        .insert({
          reported_telegram_id: reportedId,
          reported_name: target.name || "Pelari",
          reported_bib: target.bib || "",
          community,
          reporter_telegram_id: reporterId,
          reporter_name: reporterProfile?.name || "Pelari Komunitas",
          reason: reason || "Bukan anggota komunitas ini",
          status: "pending"
        })
        .select()
        .maybeSingle();

      if (insErr) {
        return res.status(500).json({ error: "Gagal mengirim laporan.", detail: insErr.message });
      }

      await notifyVideographersTelegram(supabase, inserted);
      return res.status(200).json({
        ok: true,
        report: inserted,
        message: "Laporan terkirim ke videografer untuk segera ditinjau."
      });
    }

    function isMissingColumnError(err) {
      if (!err) return false;
      const code = String(err.code || "").toUpperCase();
      const msg = String(err.message || "");
      return (
        code === "PGRST204" ||
        code === "42703" ||
        /column .* does not exist|could not find the .* column|schema cache/i.test(msg)
      );
    }

    function resolveEventCategory(ev) {
      const cat = String(ev?.category || "").trim().toLowerCase();
      if (cat === "daily") return "daily";
      if (cat === "event") return "event";
      return /^(\[daily\]|daily\b)/i.test(String(ev?.event_name || "").trim()) ? "daily" : "event";
    }

    function resolveEventMonth(ev) {
      const m = String(ev?.event_month || "").trim();
      if (/^\d{4}-\d{2}$/.test(m)) return m;
      const d = String(ev?.event_date || "").trim();
      if (/^\d{4}-\d{2}/.test(d)) return d.slice(0, 7);
      return "";
    }

    function formatIndoMonthLabel(ym) {
      const m = String(ym || "").match(/^(\d{4})-(\d{2})$/);
      if (!m) return ym || "";
      const names = [
        "Januari", "Februari", "Maret", "April", "Mei", "Juni",
        "Juli", "Agustus", "September", "Oktober", "November", "Desember"
      ];
      const idx = Math.max(0, Math.min(11, Number(m[2]) - 1));
      return `${names[idx]} ${m[1]}`;
    }

    async function resolveAllowedEventIdsByCategoryMonth(categoryParam, monthParam) {
      const catNorm = String(categoryParam || "").trim().toLowerCase();
      const monthNorm = /^\d{4}-\d{2}$/.test(String(monthParam || "").trim()) ? String(monthParam).trim() : "";
      if (!catNorm && !monthNorm) return null;

      const { data: allEvs } = await supabase
        .from("bib_events")
        .select("*")
        .eq("is_active", true)
        .limit(200);

      const matchedIds = [];
      for (const ev of allEvs || []) {
        const evCat = resolveEventCategory(ev);
        const evMonth = resolveEventMonth(ev);
        if (catNorm && evCat !== catNorm) continue;
        if (monthNorm && evMonth !== monthNorm) continue;
        matchedIds.push(ev.id);
      }
      return matchedIds;
    }

    // =========================================================================
    // 5B. GALLERY DATA (PUBLIC GET): Daily Google Foto + Daily Bulanan Video + Event BIB List
    // =========================================================================
    if (route === "gallery-data") {
      const fetchAllVidStatsRows = async () => {
        const colsRich = "event_id, gdrive_file_id, bib_code, form_json_drive_id, hires_normal_drive_id, hires_slowmo_drive_id, has_hires";
        const colsBasic = "event_id, gdrive_file_id, bib_code";
        const allRows = [];
        let activeCols = colsRich;
        const pageSize = 1000;
        for (let from = 0; from < 20000; from += pageSize) {
          let { data, error } = await supabase
            .from("bib_videos")
            .select(activeCols)
            .range(from, from + pageSize - 1);
          if (isMissingColumnError(error) && activeCols === colsRich) {
            activeCols = colsBasic;
            const fb = await supabase
              .from("bib_videos")
              .select(activeCols)
              .range(from, from + pageSize - 1);
            data = fb.data;
            error = fb.error;
          }
          if (error || !Array.isArray(data) || data.length === 0) break;
          allRows.push(...data);
          if (data.length < pageSize) break;
        }
        return allRows;
      };

      const [
        { data: events, error: eErr },
        vidCounts,
        socialLinks
      ] = await Promise.all([
        supabase
          .from("bib_events")
          .select("*")
          .eq("is_active", true)
          .order("event_date", { ascending: false })
          .order("id", { ascending: false })
          .limit(120),
        fetchAllVidStatsRows(),
        getSocialLinks(supabase)
      ]);

      const clipSets = new Map();
      const bibSets = new Map();
      const jsonSets = new Map();
      const hiresNormalSets = new Map();
      const hiresSlowmoSets = new Map();
      const hiresClipSets = new Map();

      for (const row of vidCounts || []) {
        const key = String(row.event_id);
        if (!clipSets.has(key)) {
          clipSets.set(key, new Set());
          bibSets.set(key, new Set());
          jsonSets.set(key, new Set());
          hiresNormalSets.set(key, new Set());
          hiresSlowmoSets.set(key, new Set());
          hiresClipSets.set(key, new Set());
        }
        if (row.gdrive_file_id) clipSets.get(key).add(row.gdrive_file_id);
        if (row.bib_code) bibSets.get(key).add(row.bib_code);
        if (row.form_json_drive_id) jsonSets.get(key).add(String(row.form_json_drive_id));
        if (row.hires_normal_drive_id) hiresNormalSets.get(key).add(String(row.hires_normal_drive_id));
        if (row.hires_slowmo_drive_id) hiresSlowmoSets.get(key).add(String(row.hires_slowmo_drive_id));
        if (row.has_hires || row.hires_normal_drive_id || row.hires_slowmo_drive_id) {
          if (row.gdrive_file_id) hiresClipSets.get(key).add(row.gdrive_file_id);
        }
      }

      const eventList = [];
      const dailyEvents = [];
      for (const ev of !eErr && Array.isArray(events) ? events : []) {
        const key = String(ev.id);
        const cat = resolveEventCategory(ev);
        const evMonth = resolveEventMonth(ev);
        const evSummary = ev?.sync_summary && typeof ev.sync_summary === "object" ? ev.sync_summary : {};
        const customSpot = String(evSummary.custom_spot || "").trim();
        const hiresFolderUrl = String(evSummary.hires_folder_url || evSummary.hires_combined_folder_url || "").trim();
        const hrNormCnt = hiresNormalSets.get(key)?.size || 0;
        const hrSlowCnt = hiresSlowmoSets.get(key)?.size || 0;
        const hrClipCnt = hiresClipSets.get(key)?.size || 0;
        const hrTotalFiles = hrNormCnt + hrSlowCnt > 0 ? hrNormCnt + hrSlowCnt : hrClipCnt;
        const enriched = {
          ...ev,
          category: cat,
          event_month: evMonth,
          custom_spot: customSpot,
          hires_folder_url: hiresFolderUrl,
          clip_count: clipSets.get(key)?.size || 0,
          bib_count: bibSets.get(key)?.size || 0,
          json_count: jsonSets.get(key)?.size || 0,
          hires_count: hrTotalFiles,
          hires_normal_count: hrNormCnt,
          hires_slowmo_count: hrSlowCnt,
          hires_clip_count: hrClipCnt
        };
        if (cat === "daily") {
          dailyEvents.push(enriched);
        } else {
          eventList.push(enriched);
        }
      }

      dailyEvents.sort((a, b) => String(b.event_date || b.event_month || "").localeCompare(String(a.event_date || a.event_month || "")) || b.id - a.id);

      setPublicEdgeCache(30, 120, 15);
      return res.status(200).json({
        ok: true,
        dailyLinks: [],
        events: eventList,
        dailyEvents,
        socialLinks
      });
    }

    // Helper format video item konsisten untuk BIB Search, Track Search, & Galeri Manual
    const VIDEO_SELECT_RICH =
      "id, event_id, bib_code, bib_digits, all_bibs, bibs, file_name, orig_name, spot_name, folder_path, gdrive_file_id, captured_time, recorded_at, duration_sec, lat, lon, file_size_bytes, gdrive_modified_time, raw_meta, form_json, form_score, form_grade, form_cadence_est, form_sym, form_view, hires_normal_drive_id, hires_normal_url, hires_normal_size, hires_slowmo_drive_id, hires_slowmo_url, hires_slowmo_size, form_json_drive_id, form_json_url, has_hires, created_at";
    const VIDEO_SELECT_V15 =
      "id, event_id, bib_code, bib_digits, all_bibs, bibs, file_name, orig_name, spot_name, folder_path, gdrive_file_id, captured_time, recorded_at, duration_sec, lat, lon, file_size_bytes, gdrive_modified_time, raw_meta, form_json, form_score, form_grade, form_cadence_est, form_sym, form_view, created_at";
    const VIDEO_SELECT_LEGACY =
      "id, event_id, bib_code, bib_digits, all_bibs, file_name, gdrive_file_id, captured_time, created_at";

    function normalizeTimeFilterToSec(hhmm) {
      const m = String(hhmm || "").trim().match(/^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);
      if (!m) return null;
      return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0);
    }

    function getVideoWibClockSec(row) {
      const cap = normalizeTimeFilterToSec(row?.captured_time);
      if (cap !== null) return cap;
      if (row?.recorded_at) {
        const d = new Date(row.recorded_at);
        if (Number.isFinite(d.getTime())) {
          const wib = new Date(d.getTime() + 7 * 3600 * 1000);
          return wib.getUTCHours() * 3600 + wib.getUTCMinutes() * 60 + wib.getUTCSeconds();
        }
      }
      return null;
    }

    function mergeAndFormatVideoRows(rows, eventMap) {
      const byClipKey = new Map();

      for (const r of rows || []) {
        if (!r?.gdrive_file_id) continue;
        const clipKey = `${r.event_id}:${r.gdrive_file_id}`;
        const rowBibs = Array.isArray(r.bibs) && r.bibs.length > 0
          ? r.bibs
          : String(r.all_bibs || r.bib_code || "")
              .split(/[\s,;|/]+/)
              .map((b) => normalizeBibCode(b))
              .filter((b) => b.length >= 2);

        if (byClipKey.has(clipKey)) {
          const existing = byClipKey.get(clipKey);
          for (const b of rowBibs) {
            if (b && !existing._bibSet.has(b)) {
              existing._bibSet.add(b);
              existing.bibs.push(b);
            }
          }
          if (!existing.bib_code && r.bib_code) existing.bib_code = r.bib_code;
          if (existing.lat == null && r.lat != null) existing.lat = Number(r.lat);
          if (existing.lon == null && r.lon != null) existing.lon = Number(r.lon);
          if (!existing.recorded_at && r.recorded_at) existing.recorded_at = r.recorded_at;
          if (!existing.orig_name && r.orig_name) existing.orig_name = r.orig_name;
          if (!existing.spot_name && r.spot_name) existing.spot_name = r.spot_name;
          if (existing.duration_sec == null && r.duration_sec != null) existing.duration_sec = Number(r.duration_sec);
          if (!existing.raw_meta && r.raw_meta) existing.raw_meta = r.raw_meta;
          if (!existing.form_json && r.form_json) existing.form_json = r.form_json;
          if (existing.form_score == null && r.form_score != null) existing.form_score = Number(r.form_score);
          if (!existing.form_grade && r.form_grade) existing.form_grade = r.form_grade;
          if (existing.form_cadence_est == null && r.form_cadence_est != null) existing.form_cadence_est = Number(r.form_cadence_est);
          if (existing.form_sym == null && r.form_sym != null) existing.form_sym = Number(r.form_sym);
          if (!existing.form_view && r.form_view) existing.form_view = r.form_view;
          if (!existing.hires_normal_drive_id && r.hires_normal_drive_id) existing.hires_normal_drive_id = r.hires_normal_drive_id;
          if (!existing.hires_normal_url && r.hires_normal_url) existing.hires_normal_url = r.hires_normal_url;
          if (existing.hires_normal_size == null && r.hires_normal_size != null) existing.hires_normal_size = Number(r.hires_normal_size);
          if (!existing.hires_slowmo_drive_id && r.hires_slowmo_drive_id) existing.hires_slowmo_drive_id = r.hires_slowmo_drive_id;
          if (!existing.hires_slowmo_url && r.hires_slowmo_url) existing.hires_slowmo_url = r.hires_slowmo_url;
          if (existing.hires_slowmo_size == null && r.hires_slowmo_size != null) existing.hires_slowmo_size = Number(r.hires_slowmo_size);
          if (!existing.form_json_drive_id && r.form_json_drive_id) existing.form_json_drive_id = r.form_json_drive_id;
          if (!existing.form_json_url && r.form_json_url) existing.form_json_url = r.form_json_url;
          if (r.has_hires) existing.has_hires = true;
          continue;
        }

        const ev = eventMap.get(String(r.event_id));
        const encId = encodeURIComponent(r.gdrive_file_id);
        const bibSet = new Set(rowBibs);
        const bibArr = Array.from(bibSet);

        byClipKey.set(clipKey, {
          id: r.id,
          event_id: r.event_id,
          event_name: ev?.event_name || "Event Lari",
          event_date: ev?.event_date || "",
          event_gphoto_url: ev?.gphoto_url || "",
          bib_code: r.bib_code || bibArr[0] || "",
          bibs: bibArr,
          all_bibs: bibArr.join(", "),
          file_name: r.file_name || "",
          orig_name: r.orig_name || "",
          spot_name: r.spot_name || "",
          folder_path: r.folder_path || "",
          gdrive_file_id: r.gdrive_file_id,
          captured_time: r.captured_time || "",
          recorded_at: r.recorded_at || null,
          duration_sec: r.duration_sec != null ? Number(r.duration_sec) : null,
          lat: r.lat != null ? Number(r.lat) : null,
          lon: r.lon != null ? Number(r.lon) : null,
          file_size_bytes: r.file_size_bytes != null ? Number(r.file_size_bytes) : null,
          raw_meta: r.raw_meta || null,
          form_json: r.form_json || null,
          form_score: r.form_score != null ? Number(r.form_score) : null,
          form_grade: r.form_grade || null,
          form_cadence_est: r.form_cadence_est != null ? Number(r.form_cadence_est) : null,
          form_sym: r.form_sym != null ? Number(r.form_sym) : null,
          form_view: r.form_view || null,
          hires_normal_drive_id: r.hires_normal_drive_id || null,
          hires_normal_url: r.hires_normal_url || null,
          hires_normal_size: r.hires_normal_size != null ? Number(r.hires_normal_size) : null,
          hires_slowmo_drive_id: r.hires_slowmo_drive_id || null,
          hires_slowmo_url: r.hires_slowmo_url || null,
          hires_slowmo_size: r.hires_slowmo_size != null ? Number(r.hires_slowmo_size) : null,
          form_json_drive_id: r.form_json_drive_id || null,
          form_json_url: r.form_json_url || null,
          has_hires: Boolean(
            r.has_hires ||
            r.hires_normal_drive_id ||
            r.hires_normal_url ||
            r.hires_slowmo_drive_id ||
            r.hires_slowmo_url
          ),
          clip_stem: extractClipStem(r.orig_name || r.file_name || ""),
          thumbnail_url: `https://drive.google.com/thumbnail?id=${encId}&sz=w480`,
          preview_url: `https://drive.google.com/file/d/${encId}/preview`,
          open_url: `https://drive.google.com/file/d/${encId}/view`,
          _bibSet: bibSet
        });
      }

      // Kumpulkan seluruh Drive ID yang sudah terhubung sebagai aset Hi-Res milik klip lain
      const linkedHiResFileIds = new Set();
      for (const item of byClipKey.values()) {
        if (item.hires_normal_drive_id && item.hires_normal_drive_id !== item.gdrive_file_id) {
          linkedHiResFileIds.add(String(item.hires_normal_drive_id));
        }
        if (item.hires_slowmo_drive_id && item.hires_slowmo_drive_id !== item.gdrive_file_id) {
          linkedHiResFileIds.add(String(item.hires_slowmo_drive_id));
        }
      }

      const rawList = [];
      for (const item of byClipKey.values()) {
        // Buang baris mandiri bila gdrive_file_id-nya sebenarnya adalah file Hi-Res (Grading/Slowmo) milik klip lain
        if (linkedHiResFileIds.has(String(item.gdrive_file_id)) && !item.hires_normal_drive_id && !item.hires_slowmo_drive_id) {
          continue;
        }
        item.all_bibs = item.bibs.join(", ");
        item.form = extractFormFromRow(item);
        if (item.form) {
          if (item.form_score == null && item.form.score != null) item.form_score = item.form.score;
          if (!item.form_grade && item.form.grade) item.form_grade = item.form.grade;
          if (item.form_cadence_est == null && item.form.cadence_est != null) item.form_cadence_est = item.form.cadence_est;
          if (item.form_sym == null && item.form.sym != null) item.form_sym = item.form.sym;
          if (!item.form_view && item.form.view) item.form_view = item.form.view;
        }
        item.has_hires = Boolean(
          item.has_hires ||
          item.hires_normal_drive_id ||
          item.hires_normal_url ||
          item.hires_slowmo_drive_id ||
          item.hires_slowmo_url
        );
        item.has_form_json = Boolean(item.form_json_drive_id || item.form_json_url);
        rawList.push(item);
      }

      // Deduplikasi tahap 2: gabungkan video ganda/double dalam 1 event dengan kode klip (stem kanonik) yang sama
      const canonicalStemOf = (it) => {
        const st = String(it.clip_stem || extractClipStem(it.orig_name || it.file_name || "") || "").toUpperCase();
        if (!st) return "";
        const aliases = expandCameraStemAliases(st);
        const digitCanon = aliases.find((a) => /^[A-Z]\d{3,8}$/.test(a));
        return digitCanon || aliases[0] || st;
      };
      const isHiResNamedRow = (it) => {
        return detectHiResSubfolderRole(it.folder_path || "", it.file_name || it.orig_name || "");
      };
      const scorePrimaryClip = (it) => {
        let s = 0;
        const hrRole = isHiResNamedRow(it);
        if (!hrRole) s += 50;
        if (it.has_hires) s += 30;
        if (it.hires_normal_drive_id) s += 15;
        if (it.hires_slowmo_drive_id) s += 10;
        if (it.form_json_drive_id || it.form_score != null) s += 12;
        if (it.lat != null && it.lon != null) s += 8;
        if (it.bibs && it.bibs.length > 0) s += 5;
        if (it.recorded_at) s += 3;
        return s;
      };

      const byEventStem = new Map();
      const out = [];
      for (const item of rawList) {
        const cStem = canonicalStemOf(item);
        const dedupKey = cStem ? `${item.event_id}:${cStem}` : `${item.event_id}:${item.gdrive_file_id}`;
        if (!byEventStem.has(dedupKey)) {
          byEventStem.set(dedupKey, item);
          out.push(item);
          continue;
        }
        const prev = byEventStem.get(dedupKey);
        let primary = prev;
        let dup = item;
        if (scorePrimaryClip(item) > scorePrimaryClip(prev)) {
          primary = item;
          dup = prev;
          byEventStem.set(dedupKey, primary);
          const idx = out.indexOf(prev);
          if (idx >= 0) out[idx] = primary;
        }
        for (const b of dup.bibs || []) {
          if (b && !primary._bibSet.has(b)) {
            primary._bibSet.add(b);
            primary.bibs.push(b);
          }
        }
        primary.all_bibs = primary.bibs.join(", ");
        if (!primary.bib_code && dup.bib_code) primary.bib_code = dup.bib_code;
        if (primary.lat == null && dup.lat != null) primary.lat = dup.lat;
        if (primary.lon == null && dup.lon != null) primary.lon = dup.lon;
        if (!primary.recorded_at && dup.recorded_at) primary.recorded_at = dup.recorded_at;
        if (!primary.spot_name && dup.spot_name) primary.spot_name = dup.spot_name;
        if (primary.duration_sec == null && dup.duration_sec != null) primary.duration_sec = dup.duration_sec;
        if (!primary.form_json && dup.form_json) primary.form_json = dup.form_json;
        if (!primary.form && dup.form) primary.form = dup.form;
        if (primary.form_score == null && dup.form_score != null) primary.form_score = dup.form_score;
        if (!primary.form_grade && dup.form_grade) primary.form_grade = dup.form_grade;
        if (primary.form_cadence_est == null && dup.form_cadence_est != null) primary.form_cadence_est = dup.form_cadence_est;
        if (primary.form_sym == null && dup.form_sym != null) primary.form_sym = dup.form_sym;
        if (!primary.form_view && dup.form_view) primary.form_view = dup.form_view;
        if (!primary.form_json_drive_id && dup.form_json_drive_id) primary.form_json_drive_id = dup.form_json_drive_id;
        if (!primary.form_json_url && dup.form_json_url) primary.form_json_url = dup.form_json_url;

        // Jika duplikat adalah file Grading/Slowmo yang sempat terindeks, serap jadi tautan Hi-Res
        const dupRole = isHiResNamedRow(dup);
        if (!primary.hires_normal_drive_id) {
          if (dup.hires_normal_drive_id) {
            primary.hires_normal_drive_id = dup.hires_normal_drive_id;
            primary.hires_normal_url = dup.hires_normal_url;
            primary.hires_normal_size = dup.hires_normal_size;
          } else if (dupRole === "normal" && dup.gdrive_file_id !== primary.gdrive_file_id) {
            primary.hires_normal_drive_id = dup.gdrive_file_id;
            primary.hires_normal_url = dup.open_url;
            primary.hires_normal_size = dup.file_size_bytes;
          }
        }
        if (!primary.hires_slowmo_drive_id) {
          if (dup.hires_slowmo_drive_id) {
            primary.hires_slowmo_drive_id = dup.hires_slowmo_drive_id;
            primary.hires_slowmo_url = dup.hires_slowmo_url;
            primary.hires_slowmo_size = dup.hires_slowmo_size;
          } else if (dupRole === "slowmo" && dup.gdrive_file_id !== primary.gdrive_file_id) {
            primary.hires_slowmo_drive_id = dup.gdrive_file_id;
            primary.hires_slowmo_url = dup.open_url;
            primary.hires_slowmo_size = dup.file_size_bytes;
          }
        }
        primary.has_hires = Boolean(
          primary.has_hires ||
          primary.hires_normal_drive_id ||
          primary.hires_normal_url ||
          primary.hires_slowmo_drive_id ||
          primary.hires_slowmo_url
        );
        primary.has_form_json = Boolean(primary.form_json_drive_id || primary.form_json_url);
      }

      for (const it of out) {
        delete it._bibSet;
      }
      return out;
    }

    // =========================================================================
    // 5C. BIB & KODE FILE SEARCH (PUBLIC GET): Multi-BIB, Kode File FotoYu (file_name/orig_name), Partial Match, Filter Event/Spot/Jam
    // =========================================================================
    if (route === "bib-search") {
      setPublicEdgeCache(30, 120, 15);
      const rawQ = String(req.query?.q || "").trim();
      const eventIdParam = req.query?.event_id ? Number(req.query.event_id) : null;
      const categoryParam = String(req.query?.category || "").trim().toLowerCase();
      const monthParam = String(req.query?.month || "").trim();
      const spotFilter = String(req.query?.spot || "").trim().toLowerCase();
      const timeFromSec = normalizeTimeFilterToSec(req.query?.time_from);
      const timeToSec = normalizeTimeFilterToSec(req.query?.time_to);

      let allowedEventIds = null;
      if (!eventIdParam && (categoryParam || monthParam)) {
        allowedEventIds = await resolveAllowedEventIdsByCategoryMonth(categoryParam, monthParam);
        if (Array.isArray(allowedEventIds) && allowedEventIds.length === 0) {
          return res.status(200).json({ ok: true, query: rawQ.toUpperCase(), tokens: [], count: 0, results: [] });
        }
      }

      function sanitizeFileCodeToken(rawTok) {
        return String(rawTok || "")
          .trim()
          .replace(/^#/, "")
          .replace(/\.(mp4|mov|m4v|avi|mkv|jpg|jpeg|png)$/i, "")
          .replace(/[^A-Za-z0-9_-]/g, "")
          .slice(0, 64);
      }

      function stripDateTimeForFileSearch(nameStr) {
        return String(nameStr || "")
          .replace(/\.[a-z0-9]{2,5}$/i, "")
          .replace(/(^|[^0-9])20\d{2}[-_.](?:0[1-9]|1[0-2])[-_.](?:0[1-9]|[12]\d|3[01])(?=$|[^0-9])/g, "$1 ")
          .replace(/(^|[^0-9])20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?=$|[^0-9])/g, "$1 ")
          .replace(/(^|[^0-9])(?:[01]\d|2[0-3])[-.:_][0-5]\d[-.:_][0-5]\d(?=$|[^0-9])/g, "$1 ")
          .trim();
      }

      const parsedItems = [];
      const seenItemKeys = new Set();
      for (const piece of rawQ.split(/[\s,;|]+/)) {
        const fileTok = sanitizeFileCodeToken(piece);
        if (!fileTok) continue;
        const key = fileTok.toUpperCase();
        if (seenItemKeys.has(key)) continue;
        seenItemKeys.add(key);
        const bibTok = normalizeBibCode(fileTok);
        const digitsOnly = extractBibDigits(fileTok);
        const digitsNoZero = digitsOnly.replace(/^0+/, "");
        const hasLetter = /[A-Z]/i.test(fileTok);
        parsedItems.push({
          display: fileTok.toUpperCase(),
          fileUpper: fileTok.toUpperCase(),
          fileCompact: fileTok.replace(/[^A-Za-z0-9]/g, "").toUpperCase(),
          bibTok,
          digitsOnly,
          digitsNoZero,
          hasLetter
        });
        if (parsedItems.length >= 8) break;
      }

      if (parsedItems.length === 0) {
        return res.status(400).json({ error: "Masukkan minimal 1 nomor BIB atau kode file terlebih dahulu." });
      }

      const orClausesRich = [];
      const orClausesLegacy = [];
      const addClause = (clause, richOnly = false) => {
        orClausesRich.push(clause);
        if (!richOnly) orClausesLegacy.push(clause);
      };

      for (const it of parsedItems) {
        // 1. Pencocokan BIB
        if (it.bibTok) {
          if (it.hasLetter) {
            addClause(`bib_code.eq.${it.bibTok}`);
            addClause(`bib_code.ilike.%${it.bibTok}%`);
            addClause(`all_bibs.ilike.%${it.bibTok}%`);
          } else if (it.digitsOnly) {
            addClause(`bib_code.eq.${it.bibTok}`);
            addClause(`bib_digits.eq.${it.digitsOnly}`);
            addClause(`bib_code.ilike.%${it.digitsOnly}%`);
            if (it.digitsNoZero && it.digitsNoZero !== it.digitsOnly) {
              addClause(`bib_digits.eq.${it.digitsNoZero}`);
            }
            if (it.digitsOnly.length <= 4) {
              addClause(`bib_digits.like.%${it.digitsOnly}`);
            }
          } else {
            addClause(`bib_code.ilike.%${it.bibTok}%`);
          }
        }

        // 2. Pencocokan Kode File (untuk cek full preview dari FotoYu 4 dtk: mis. C0365, DSC01234, C0365_A2003)
        const allowFileClause = it.hasLetter ? it.fileUpper.length >= 2 : it.digitsOnly.length >= 3;
        if (allowFileClause) {
          addClause(`file_name.ilike.%${it.fileUpper}%`);
          addClause(`orig_name.ilike.%${it.fileUpper}%`, true);
          if (it.fileCompact && it.fileCompact !== it.fileUpper && it.fileCompact.length >= 3) {
            addClause(`file_name.ilike.%${it.fileCompact}%`);
            addClause(`orig_name.ilike.%${it.fileCompact}%`, true);
          }
        }
      }

      const runBibQuery = async (selectCols, clauses) => {
        let q = supabase
          .from("bib_videos")
          .select(selectCols)
          .or(Array.from(new Set(clauses)).join(","))
          .order("id", { ascending: false })
          .limit(250);
        if (eventIdParam && Number.isFinite(eventIdParam)) {
          q = q.eq("event_id", eventIdParam);
        } else if (Array.isArray(allowedEventIds) && allowedEventIds.length > 0) {
          q = q.in("event_id", allowedEventIds);
        }
        return q;
      };

      let { data: rows, error: sErr } = await runBibQuery(VIDEO_SELECT_RICH, orClausesRich);
      if (isMissingColumnError(sErr)) {
        const fb15 = await runBibQuery(VIDEO_SELECT_V15, orClausesRich);
        rows = fb15.data;
        sErr = fb15.error;
      }
      if (isMissingColumnError(sErr)) {
        const fb = await runBibQuery(VIDEO_SELECT_LEGACY, orClausesLegacy);
        rows = fb.data;
        sErr = fb.error;
      }
      if (sErr) {
        return res.status(500).json({ error: "Gagal mencari BIB / Kode File.", detail: sErr.message });
      }

      // Filter & beri skor kecocokan (BIB + Kode File FotoYu) + filter spot & rentang jam
      const matchMetaByClipKey = new Map();
      const matchedRows = (rows || []).filter((r) => {
        const rowCode = normalizeBibCode(r.bib_code || "");
        const rowDigits = String(r.bib_digits || extractBibDigits(rowCode));
        const rowNoZero = rowDigits.replace(/^0+/, "");
        const allNorm = String(r.all_bibs || "").toUpperCase();

        const rawFileBase = String(r.file_name || "").replace(/\.[a-z0-9]{2,5}$/i, "").toUpperCase();
        const rawOrigBase = String(r.orig_name || "").replace(/\.[a-z0-9]{2,5}$/i, "").toUpperCase();
        const cleanFileBase = stripDateTimeForFileSearch(r.file_name || "").toUpperCase();
        const cleanOrigBase = stripDateTimeForFileSearch(r.orig_name || "").toUpperCase();
        const compactFile = cleanFileBase.replace(/[^A-Z0-9]/g, "");
        const compactOrig = cleanOrigBase.replace(/[^A-Z0-9]/g, "");

        let matchedByBib = false;
        let matchedByFile = false;
        let rankScore = 0;

        for (const it of parsedItems) {
          // A. Cek kecocokan BIB
          if (it.bibTok) {
            if (it.hasLetter) {
              if (rowCode === it.bibTok) {
                matchedByBib = true;
                rankScore = Math.max(rankScore, 100);
              } else if (rowCode.includes(it.bibTok) || allNorm.includes(it.bibTok)) {
                matchedByBib = true;
                rankScore = Math.max(rankScore, 80);
              }
            } else if (it.digitsOnly) {
              if (rowCode === it.bibTok || rowDigits === it.digitsOnly) {
                matchedByBib = true;
                rankScore = Math.max(rankScore, 100);
              } else if (it.digitsNoZero && rowNoZero === it.digitsNoZero) {
                matchedByBib = true;
                rankScore = Math.max(rankScore, 95);
              } else if (
                it.digitsOnly.length >= 2 &&
                (rowDigits.includes(it.digitsOnly) || allNorm.includes(it.digitsOnly))
              ) {
                matchedByBib = true;
                rankScore = Math.max(rankScore, 75);
              }
            }
          }

          // B. Cek kecocokan Kode File (orig_name & file_name)
          const canMatchFile = it.hasLetter ? it.fileUpper.length >= 2 : it.digitsOnly.length >= 3;
          if (canMatchFile) {
            const exactFileHit =
              (rawOrigBase && rawOrigBase === it.fileUpper) ||
              (rawFileBase && rawFileBase === it.fileUpper) ||
              (cleanOrigBase && cleanOrigBase.split(/[^A-Z0-9]+/).includes(it.fileUpper)) ||
              (cleanFileBase && cleanFileBase.split(/[^A-Z0-9]+/).includes(it.fileUpper));

            const partialFileHit =
              (cleanOrigBase && cleanOrigBase.includes(it.fileUpper)) ||
              (cleanFileBase && cleanFileBase.includes(it.fileUpper)) ||
              (it.fileCompact.length >= 3 &&
                ((compactOrig && compactOrig.includes(it.fileCompact)) ||
                  (compactFile && compactFile.includes(it.fileCompact))));

            if (exactFileHit) {
              matchedByFile = true;
              rankScore = Math.max(rankScore, 98);
            } else if (partialFileHit) {
              matchedByFile = true;
              rankScore = Math.max(rankScore, 72);
            }
          }
        }

        if (!matchedByBib && !matchedByFile) return false;

        if (spotFilter) {
          const spotHay = `${r.spot_name || ""} ${r.folder_path || ""}`.toLowerCase();
          if (!spotHay.includes(spotFilter)) return false;
        }

        if (timeFromSec !== null || timeToSec !== null) {
          const vidSec = getVideoWibClockSec(r);
          if (vidSec === null) return false;
          if (timeFromSec !== null && vidSec < timeFromSec) return false;
          if (timeToSec !== null && vidSec > timeToSec) return false;
        }

        const clipKey = `${r.event_id}:${r.gdrive_file_id}`;
        const prevMeta = matchMetaByClipKey.get(clipKey) || { byBib: false, byFile: false, score: 0 };
        matchMetaByClipKey.set(clipKey, {
          byBib: prevMeta.byBib || matchedByBib,
          byFile: prevMeta.byFile || matchedByFile,
          score: Math.max(prevMeta.score, rankScore)
        });
        return true;
      });

      const evIds = Array.from(new Set(matchedRows.map((r) => r.event_id).filter(Boolean)));
      const eventMap = new Map();
      if (evIds.length > 0) {
        const { data: evRows } = await supabase.from("bib_events").select("*").in("id", evIds);
        for (const ev of evRows || []) {
          eventMap.set(String(ev.id), ev);
        }
      }

      const results = mergeAndFormatVideoRows(matchedRows, eventMap)
        .map((item) => {
          const clipKey = `${item.event_id}:${item.gdrive_file_id}`;
          const m = matchMetaByClipKey.get(clipKey) || { byBib: true, byFile: false, score: 50 };
          return {
            ...item,
            match_type: m.byBib && m.byFile ? "bib_and_file" : m.byFile ? "file" : "bib",
            _rank: m.score
          };
        })
        .sort((a, b) => (b._rank || 0) - (a._rank || 0) || (b.id || 0) - (a.id || 0))
        .map(({ _rank, ...rest }) => rest);

      const displayTokens = parsedItems.map((it) => it.display);
      return res.status(200).json({
        ok: true,
        query: displayTokens.join(", "),
        tokens: displayTokens,
        count: results.length,
        results
      });
    }

    // =========================================================================
    // 5C-1. VIDEO STREAM PROXY (PUBLIC GET/HEAD): Range-chunked MP4 (<=2MB/chunk)
    //       Memungkinkan Custom HTML5 Video Player tanpa UI iframe Google Drive
    // =========================================================================
    if (route === "video-stream") {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Range");
      res.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");

      if (req.method === "OPTIONS") {
        return res.status(204).end();
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        return res.status(405).json({ error: "Method not allowed" });
      }
      const fileId = String(req.query?.id || "").trim();
      if (!/^[A-Za-z0-9_-]{10,120}$/.test(fileId)) {
        return res.status(400).json({ error: "ID video tidak valid." });
      }

      // Pastikan fileId terdaftar di indeks bib_videos (preview, hires_normal, atau hires_slowmo)
      let { data: indexedRow, error: idxErr } = await supabase
        .from("bib_videos")
        .select("gdrive_file_id, file_name, orig_name, hires_normal_drive_id, hires_slowmo_drive_id")
        .or(`gdrive_file_id.eq.${fileId},hires_normal_drive_id.eq.${fileId},hires_slowmo_drive_id.eq.${fileId}`)
        .limit(1)
        .maybeSingle();
      if (isMissingColumnError(idxErr)) {
        const fbRow = await supabase
          .from("bib_videos")
          .select("gdrive_file_id, file_name")
          .eq("gdrive_file_id", fileId)
          .limit(1)
          .maybeSingle();
        indexedRow = fbRow.data;
      }

      if (!indexedRow) {
        return res.status(404).json({ error: "Video tidak ditemukan di katalog." });
      }

      let auth = null;
      try {
        auth = await resolveDriveAuth();
      } catch {}

      // Batasi 3 MB per chunk agar lebih cepat & tetap aman di bawah limit 4.5 MB Serverless Vercel
      const MAX_CHUNK_BYTES = 3 * 1024 * 1024;
      const rawRange = String(req.headers?.range || "").trim();
      let start = 0;
      let reqEnd = null;
      const rangeMatch = rawRange.match(/^bytes=(\d+)-(\d*)$/i);
      if (rangeMatch) {
        start = Number(rangeMatch[1]);
        if (rangeMatch[2] !== "") {
          reqEnd = Number(rangeMatch[2]);
        }
      }
      if (!Number.isFinite(start) || start < 0) start = 0;
      let end =
        reqEnd !== null && Number.isFinite(reqEnd) && reqEnd >= start
          ? Math.min(reqEnd, start + MAX_CHUNK_BYTES - 1)
          : start + MAX_CHUNK_BYTES - 1;

      const fetchResult = await fetchDriveMediaResilient(fileId, auth, {
        range: `bytes=${start}-${end}`,
        timeoutMs: 15000,
        expectType: "video"
      });

      if (fetchResult.status === 416 && fetchResult.resp) {
        const cr = fetchResult.resp.headers.get("content-range");
        if (cr) res.setHeader("Content-Range", cr);
        return res.status(416).end();
      }

      if (!fetchResult.ok || !fetchResult.resp) {
        res.setHeader("Cache-Control", "no-store");
        return res.status(502).json({
          error: `Google Drive stream gagal: ${fetchResult.error || "HTTP 403"}`
        });
      }

      const driveRes = fetchResult.resp;
      const rawCt = String(driveRes.headers.get("content-type") || "").toLowerCase();
      const lowerName = String(indexedRow.file_name || "").toLowerCase();
      const contentType =
        rawCt.startsWith("video/")
          ? rawCt
          : lowerName.endsWith(".mov")
            ? "video/quicktime"
            : "video/mp4";

      const contentRange = driveRes.headers.get("content-range");
      const outStatus = contentRange ? 206 : 200;

      res.setHeader("Content-Type", contentType);
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Cache-Control", "public, max-age=3600, s-maxage=3600");
      if (contentRange) {
        res.setHeader("Content-Range", contentRange);
      }

      if (req.method === "HEAD") {
        const cl = driveRes.headers.get("content-length");
        if (cl) res.setHeader("Content-Length", cl);
        return res.status(outStatus).end();
      }

      const buf = Buffer.from(await driveRes.arrayBuffer());
      res.setHeader("Content-Length", String(buf.length));
      return res.status(outStatus).send(buf);
    }

    // =========================================================================
    // 5C-1B. FILE DOWNLOAD PROXY / REDIRECT (Hi-Res Normal, Hi-Res Slowmo, Preview)
    //        Aman terhadap batas 4.5 MB Vercel & ramah mobile/desktop tanpa blokir CORS
    // =========================================================================
    if (route === "file-download") {
      if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
      const fileId = String(req.query?.id || "").trim();
      const kind = String(req.query?.kind || "normal").trim().toLowerCase();
      if (!/^[A-Za-z0-9_-]{10,120}$/.test(fileId)) {
        return res.status(400).json({ error: "ID file tidak valid." });
      }

      let { data: rowHit, error: hitErr } = await supabase
        .from("bib_videos")
        .select("gdrive_file_id, file_name, orig_name, hires_normal_drive_id, hires_normal_url, hires_normal_size, hires_slowmo_drive_id, hires_slowmo_url, hires_slowmo_size")
        .or(`gdrive_file_id.eq.${fileId},hires_normal_drive_id.eq.${fileId},hires_slowmo_drive_id.eq.${fileId}`)
        .limit(1)
        .maybeSingle();
      if (isMissingColumnError(hitErr)) {
        const fbHit = await supabase
          .from("bib_videos")
          .select("gdrive_file_id, file_name, orig_name")
          .eq("gdrive_file_id", fileId)
          .limit(1)
          .maybeSingle();
        rowHit = fbHit.data;
      }

      if (!rowHit) {
        return res.status(404).json({ error: "File tidak ditemukan di katalog." });
      }

      const stem = extractClipStem(rowHit.orig_name || rowHit.file_name || "video") || "video";
      const safeReqName = String(req.query?.name || "").replace(/[^A-Za-z0-9._ -]+/g, "").trim();
      const suffix = kind === "slowmo" ? "_HiRes_Slowmo.mp4" : kind === "normal" ? "_HiRes_Normal.mp4" : "_Preview.mp4";
      const dlFileName = safeReqName || `${stem}${suffix}`;

      const knownSize =
        fileId === rowHit.hires_normal_drive_id
          ? Number(rowHit.hires_normal_size || 0)
          : fileId === rowHit.hires_slowmo_drive_id
            ? Number(rowHit.hires_slowmo_size || 0)
            : 0;

      // File kecil (<= 3.8 MB): proxy langsung dengan header Content-Disposition attachment
      if (knownSize > 0 && knownSize <= 3.8 * 1024 * 1024) {
        try {
          const auth = await resolveDriveAuth();
          const mediaUrl = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`);
          mediaUrl.searchParams.set("alt", "media");
          mediaUrl.searchParams.set("supportsAllDrives", "true");
          const headers = {};
          if (auth.mode === "service_account" && auth.accessToken) {
            headers.Authorization = `Bearer ${auth.accessToken}`;
          } else if (auth.apiKey) {
            mediaUrl.searchParams.set("key", auth.apiKey);
          }
          const dRes = await fetch(mediaUrl.toString(), { headers });
          if (dRes.ok) {
            const buf = Buffer.from(await dRes.arrayBuffer());
            res.setHeader("Content-Type", "video/mp4");
            res.setHeader("Content-Disposition", `attachment; filename="${dlFileName}"`);
            res.setHeader("Content-Length", String(buf.length));
            return res.status(200).send(buf);
          }
        } catch {}
      }

      // File Hi-Res besar (> 3.8 MB): redirect langsung ke endpoint unduh Google Drive (bypass limit 4.5 MB Vercel)
      const directDlUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;
      res.setHeader("Cache-Control", "no-store");
      return res.redirect(302, directDlUrl);
    }

    // =========================================================================
    // 5C-1D. PER-VIDEO SHARE LANDING & DYNAMIC OPEN GRAPH (WHATSAPP / TELEGRAM)
    //        Menampilkan judul, deskripsi, & gambar kartu preview menarik per video
    //        lalu langsung mengarahkan browser ke /?clip=<id>
    // =========================================================================
    if (route === "share-clip") {
      if (req.method !== "GET") return res.status(405).send("Method not allowed");
      const clipId = String(req.query?.clip || req.query?.id || "").trim();
      const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
      const host = String(req.headers["x-forwarded-host"] || req.headers.host || "wans-run-tracker.vercel.app").split(",")[0].trim();
      const origin = `${proto}://${host}`;
      const targetUrl = clipId ? `${origin}/?clip=${encodeURIComponent(clipId)}` : `${origin}/?open=gallery`;

      let clipCode = "";
      let eventName = "";
      let spotName = "";
      let hasHiRes = false;

      if (clipId && /^[A-Za-z0-9_-]{10,120}$/.test(clipId)) {
        try {
          let { data: row, error: rErr } = await supabase
            .from("bib_videos")
            .select("orig_name, file_name, spot_name, all_bibs, event_id, hires_normal_drive_id, hires_normal_url, hires_slowmo_drive_id, hires_slowmo_url")
            .eq("gdrive_file_id", clipId)
            .limit(1)
            .maybeSingle();
          if (isMissingColumnError(rErr)) {
            const fb = await supabase
              .from("bib_videos")
              .select("orig_name, file_name, spot_name, all_bibs, event_id")
              .eq("gdrive_file_id", clipId)
              .limit(1)
              .maybeSingle();
            row = fb.data;
          }
          if (row) {
            const rawName = String(row.orig_name || row.file_name || "").replace(/\.[a-z0-9]{2,5}$/i, "").trim();
            clipCode = extractClipStem(rawName) || rawName.slice(0, 28);
            spotName = String(row.spot_name || "").trim();
            hasHiRes = Boolean(row.hires_normal_drive_id || row.hires_normal_url || row.hires_slowmo_drive_id || row.hires_slowmo_url);
            if (row.event_id) {
              const { data: evRow } = await supabase
                .from("bib_events")
                .select("event_name")
                .eq("id", row.event_id)
                .limit(1)
                .maybeSingle();
              if (evRow?.event_name) eventName = String(evRow.event_name).trim();
            }
          }
        } catch {}
      }

      const escHtml = (s) =>
        String(s || "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");

      const ogTitle = hasHiRes
        ? `Videomu ${clipCode ? `${clipCode} ` : ""}Sudah Ready di Download!`
        : `Cek Preview Videomu${clipCode ? ` ${clipCode}` : ""} di Sini ya!`;

      const locParts = [eventName, spotName].filter(Boolean).join(" · ");
      const ogDesc = hasHiRes
        ? `${locParts ? `${locParts} · ` : ""}Langsung download file Hi-Res & cobain Wans Form Analyzer di sini.`
        : `${locParts ? `${locParts} · ` : ""}Cek preview videomu langsung di sini ya.`;

      const ogImg = hasHiRes
        ? `${origin}/og-clip-ready.png?v=183`
        : `${origin}/og-clip-preview.png?v=183`;
      const shareUrl = `${origin}/api/app?route=share-clip&clip=${encodeURIComponent(clipId)}`;

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "public, s-maxage=300, stale-while-revalidate=600");
      return res.status(200).send(`<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escHtml(ogTitle)}</title>
  <meta name="description" content="${escHtml(ogDesc)}" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="Wans Run Tracker" />
  <meta property="og:url" content="${escHtml(shareUrl)}" />
  <meta property="og:title" content="${escHtml(ogTitle)}" />
  <meta property="og:description" content="${escHtml(ogDesc)}" />
  <meta property="og:image" content="${escHtml(ogImg)}" />
  <meta property="og:image:secure_url" content="${escHtml(ogImg)}" />
  <meta property="og:image:type" content="image/png" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="480" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escHtml(ogTitle)}" />
  <meta name="twitter:description" content="${escHtml(ogDesc)}" />
  <meta name="twitter:image" content="${escHtml(ogImg)}" />
  <meta http-equiv="refresh" content="0;url=${escHtml(targetUrl)}" />
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0e14;color:#f3f6fa;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;text-align:center;padding:24px;}
    a{color:#38bdf8;font-weight:700;text-decoration:none;}
  </style>
  <script>window.location.replace(${JSON.stringify(targetUrl)});</script>
</head>
<body>
  <div>
    <div style="font-size:15px;font-weight:700;margin-bottom:8px;">Membuka preview video...</div>
    <div style="font-size:12.5px;color:#8b97aa;">Jika tidak otomatis berpindah, <a href="${escHtml(targetUrl)}">ketuk di sini</a>.</div>
  </div>
</body>
</html>`);
    }

    // =========================================================================
    // 5C-1E. ALBUM / DAILY / EVENT SHARE LANDING & DYNAMIC OPEN GRAPH (WHATSAPP / TELEGRAM)
    //        Menampilkan kartu og-album.png (Cek Preview Videomu + Search by GPX / No BIB / Kode File)
    //        beserta nama album & tanggal, lalu langsung mengarahkan ke halaman galeri terkait
    // =========================================================================
    if (route === "share-album") {
      if (req.method !== "GET") return res.status(405).send("Method not allowed");
      const eventIdParam = req.query?.event_id ? Number(req.query.event_id) : null;
      const dateParam = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query?.date || "").trim())
        ? String(req.query.date).trim()
        : "";
      const monthParam = /^\d{4}-\d{2}$/.test(String(req.query?.month || "").trim())
        ? String(req.query.month).trim()
        : "";
      const tabParam = String(req.query?.tab || "").trim().toLowerCase();

      const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
      const host = String(req.headers["x-forwarded-host"] || req.headers.host || "wans-run-tracker.vercel.app").split(",")[0].trim();
      const origin = `${proto}://${host}`;

      const formatShortDateId = (ymd) => {
        const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!m) return "";
        const mon = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
        return `${Number(m[3])} ${mon[Math.max(0, Math.min(11, Number(m[2]) - 1))]} ${m[1]}`;
      };

      let albumRow = null;
      try {
        if (eventIdParam && Number.isFinite(eventIdParam)) {
          const { data } = await supabase
            .from("bib_events")
            .select("*")
            .eq("id", eventIdParam)
            .limit(1)
            .maybeSingle();
          if (data) albumRow = data;
        } else if (dateParam) {
          const { data } = await supabase
            .from("bib_events")
            .select("*")
            .eq("event_date", dateParam)
            .eq("is_active", true)
            .order("id", { ascending: false })
            .limit(5);
          if (Array.isArray(data) && data.length > 0) {
            albumRow = data.find((r) => resolveEventCategory(r) === "daily") || data[0];
          }
        }
      } catch {}

      const resolvedCat = albumRow
        ? resolveEventCategory(albumRow)
        : tabParam === "event"
          ? "event"
          : "daily";
      const albumName = String(albumRow?.event_name || "").trim();
      const albumDate = String(albumRow?.event_date || dateParam || "").slice(0, 10);
      const albumMonth = String(albumRow?.event_month || monthParam || albumDate.slice(0, 7) || "").slice(0, 7);
      const albumSpot = String(albumRow?.sync_summary?.custom_spot || "").trim();

      let targetUrl = `${origin}/?open=daily`;
      if (resolvedCat === "event") {
        if (albumRow?.id) {
          targetUrl = `${origin}/?open=bib&event_id=${encodeURIComponent(albumRow.id)}${albumName ? `&event=${encodeURIComponent(albumName)}` : ""}`;
        } else {
          targetUrl = `${origin}/?open=bib`;
        }
      } else {
        if (/^\d{4}-\d{2}-\d{2}$/.test(albumDate)) {
          targetUrl = `${origin}/?open=daily&date=${encodeURIComponent(albumDate)}`;
        } else if (/^\d{4}-\d{2}$/.test(albumMonth)) {
          targetUrl = `${origin}/?open=daily&month=${encodeURIComponent(albumMonth)}`;
        }
      }

      const escHtml = (s) =>
        String(s || "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");

      const dateLabel = /^\d{4}-\d{2}-\d{2}$/.test(albumDate)
        ? formatShortDateId(albumDate)
        : /^\d{4}-\d{2}$/.test(albumMonth)
          ? formatIndoMonthLabel(albumMonth)
          : "";

      let titleDetail = "";
      if (albumName && dateLabel) {
        const lowerName = albumName.toLowerCase();
        titleDetail = lowerName.includes(dateLabel.toLowerCase().slice(0, 6))
          ? `${albumName}`
          : `${albumName} (${dateLabel})`;
      } else if (albumName) {
        titleDetail = albumName;
      } else if (dateLabel) {
        titleDetail = resolvedCat === "event" ? `Event ${dateLabel}` : `Daily ${dateLabel}`;
      }

      const ogTitle = titleDetail
        ? `Cek Preview Video ${titleDetail} di Sini ya!`
        : resolvedCat === "event"
          ? "Cek Preview Video Event di Sini ya!"
          : "Cek Preview Video Daily di Sini ya!";

      const locPrefix = [albumSpot, dateLabel && !ogTitle.includes(dateLabel) ? dateLabel : ""].filter(Boolean).join(" · ");
      const ogDesc = `${locPrefix ? `${locPrefix} · ` : ""}Cari videomu lewat Search by GPX, No BIB, atau Kode File langsung di sini.`;

      const ogImg = `${origin}/og-album.png?v=184`;
      const selfParams = new URLSearchParams({ route: "share-album" });
      if (eventIdParam && Number.isFinite(eventIdParam)) selfParams.set("event_id", String(eventIdParam));
      if (dateParam) selfParams.set("date", dateParam);
      if (monthParam) selfParams.set("month", monthParam);
      if (tabParam) selfParams.set("tab", tabParam);
      const shareUrl = `${origin}/api/app?${selfParams.toString()}`;

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "public, s-maxage=300, stale-while-revalidate=600");
      return res.status(200).send(`<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escHtml(ogTitle)}</title>
  <meta name="description" content="${escHtml(ogDesc)}" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="Wans Run Tracker" />
  <meta property="og:url" content="${escHtml(shareUrl)}" />
  <meta property="og:title" content="${escHtml(ogTitle)}" />
  <meta property="og:description" content="${escHtml(ogDesc)}" />
  <meta property="og:image" content="${escHtml(ogImg)}" />
  <meta property="og:image:secure_url" content="${escHtml(ogImg)}" />
  <meta property="og:image:type" content="image/png" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="480" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escHtml(ogTitle)}" />
  <meta name="twitter:description" content="${escHtml(ogDesc)}" />
  <meta name="twitter:image" content="${escHtml(ogImg)}" />
  <meta http-equiv="refresh" content="0;url=${escHtml(targetUrl)}" />
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0e14;color:#f3f6fa;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;text-align:center;padding:24px;}
    a{color:#38bdf8;font-weight:700;text-decoration:none;}
  </style>
  <script>window.location.replace(${JSON.stringify(targetUrl)});</script>
</head>
<body>
  <div>
    <div style="font-size:15px;font-weight:700;margin-bottom:8px;">Membuka galeri video...</div>
    <div style="font-size:12.5px;color:#8b97aa;">Jika tidak otomatis berpindah, <a href="${escHtml(targetUrl)}">ketuk di sini</a>.</div>
  </div>
</body>
</html>`);
    }

    // =========================================================================
    // 5C-1C. FORM ANALYZER V2 JSON PROXY ({Kode}_Form Analyzer.json)
    //        Membaca file JSON lengkap (tracks 17 COCO keypoints + style + metrics) tanpa CORS
    // =========================================================================
    if (route === "form-json") {
      if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
      res.setHeader("Cache-Control", "no-store");

      let jsonDriveId = String(req.query?.id || "").trim();
      const clipId = String(req.query?.clip || "").trim();

      if (!jsonDriveId && clipId && /^[A-Za-z0-9_-]{10,120}$/.test(clipId)) {
        const { data: clipRow } = await supabase
          .from("bib_videos")
          .select("form_json_drive_id")
          .eq("gdrive_file_id", clipId)
          .limit(1)
          .maybeSingle();
        if (clipRow?.form_json_drive_id) {
          jsonDriveId = String(clipRow.form_json_drive_id).trim();
        }
      }

      if (!/^[A-Za-z0-9_-]{10,120}$/.test(jsonDriveId)) {
        return res.status(404).json({ error: "File Form Analyzer JSON belum tersedia untuk klip ini." });
      }

      // Pastikan jsonDriveId memang terdaftar di bib_videos
      const { data: verifiedRow, error: verErr } = await supabase
        .from("bib_videos")
        .select("id, form_json_drive_id")
        .eq("form_json_drive_id", jsonDriveId)
        .limit(1)
        .maybeSingle();

      if (verErr || !verifiedRow) {
        return res.status(404).json({ error: "File Form Analyzer JSON tidak ditemukan di indeks." });
      }

      let auth = null;
      try {
        auth = await resolveDriveAuth();
      } catch {}

      const fetchResult = await fetchDriveMediaResilient(jsonDriveId, auth, {
        timeoutMs: 15000,
        expectType: "json"
      });

      if (!fetchResult.ok || !fetchResult.resp) {
        return res.status(502).json({
          error: `Gagal mengunduh Form JSON (${fetchResult.error || "HTTP 403"}). Pastikan izin folder Drive = "Siapa saja yang memiliki link" (Pelihat).`
        });
      }

      const rawText = await fetchResult.resp.text();
      let parsed = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return res.status(422).json({
          error: "Isi Form Analyzer JSON tidak valid atau file Google Drive masih dibatasi (private)."
        });
      }

      // Hanya cache response 200 OK yang valid!
      setPublicEdgeCache(300, 600, 120);
      return res.status(200).json({
        ok: true,
        drive_id: jsonDriveId,
        source: fetchResult.source,
        data: parsed
      });
    }

    // =========================================================================
    // 5C-2. EVENT VIDEOS (PUBLIC GET): Katalog Video per Event (untuk Track Search & Galeri Manual GDrive)
    // =========================================================================
    if (route === "event-videos") {
      setPublicEdgeCache(30, 120, 15);
      const clipParam = String(req.query?.clip || "").trim();

      if (clipParam) {
        const runSingleClipQuery = async (selectCols) =>
          supabase
            .from("bib_videos")
            .select(selectCols)
            .eq("gdrive_file_id", clipParam)
            .limit(20);

        let { data: cRows, error: cErr } = await runSingleClipQuery(VIDEO_SELECT_RICH);
        if (isMissingColumnError(cErr)) {
          const fb15 = await runSingleClipQuery(VIDEO_SELECT_V15);
          cRows = fb15.data;
          cErr = fb15.error;
        }
        if (isMissingColumnError(cErr)) {
          const fb = await runSingleClipQuery(VIDEO_SELECT_LEGACY);
          cRows = fb.data;
          cErr = fb.error;
        }
        if (cErr) {
          return res.status(500).json({ error: "Gagal memuat detail klip.", detail: cErr.message });
        }
        const cEvIds = Array.from(new Set((cRows || []).map((r) => r.event_id).filter(Boolean)));
        const cEvMap = new Map();
        if (cEvIds.length > 0) {
          const { data: evRows } = await supabase.from("bib_events").select("*").in("id", cEvIds);
          for (const ev of evRows || []) {
            cEvMap.set(String(ev.id), ev);
          }
        }
        const formatted = mergeAndFormatVideoRows(cRows || [], cEvMap);
        return res.status(200).json({
          ok: true,
          clip: formatted[0] || null,
          videos: formatted
        });
      }

      const eventIdParam = req.query?.event_id ? Number(req.query.event_id) : null;
      const categoryParam = String(req.query?.category || "").trim().toLowerCase();
      const monthParam = String(req.query?.month || "").trim();
      const yearParam = String(req.query?.year || "").trim();
      const dateParam = String(req.query?.date || "").trim();
      const spotFilter = String(req.query?.spot || "").trim().toLowerCase();
      const folderFilter = String(req.query?.folder || "").trim().toLowerCase();
      const searchQ = String(req.query?.q || "").trim().toLowerCase();
      const formOnlyFilter = String(req.query?.form_only || "").trim() === "1";
      const sortMode = String(req.query?.sort || "time_desc").trim().toLowerCase();
      const limitParam = Math.max(20, Math.min(2500, Number(req.query?.limit || 1500)));
      const offsetParam = Math.max(0, Number(req.query?.offset || 0) || 0);
      const rawPageSize = req.query?.page_size !== undefined ? Number(req.query.page_size) : 0;
      const pageSizeParam = Number.isFinite(rawPageSize) && rawPageSize > 0
        ? Math.max(1, Math.min(200, Math.floor(rawPageSize)))
        : 0;

      let allowedEventIds = null;
      if (!eventIdParam && (categoryParam || monthParam)) {
        allowedEventIds = await resolveAllowedEventIdsByCategoryMonth(categoryParam, monthParam);
        if (Array.isArray(allowedEventIds) && allowedEventIds.length === 0) {
          return res.status(200).json({
            ok: true,
            total: 0,
            total_date_scoped: 0,
            total_unfiltered: 0,
            gps_count: 0,
            offset: offsetParam,
            page_size: pageSizeParam || 0,
            has_more: false,
            active_dates: [],
            spot_counts: [],
            spots: [],
            folders: [],
            videos: []
          });
        }
      }

      const runVideosQuery = async (selectCols) => {
        let q = supabase
          .from("bib_videos")
          .select(selectCols)
          .order("id", { ascending: false })
          .limit(limitParam);
        if (eventIdParam && Number.isFinite(eventIdParam)) {
          q = q.eq("event_id", eventIdParam);
        } else if (Array.isArray(allowedEventIds) && allowedEventIds.length > 0) {
          q = q.in("event_id", allowedEventIds);
        }
        return q;
      };

      let { data: rows, error: vErr } = await runVideosQuery(VIDEO_SELECT_RICH);
      if (isMissingColumnError(vErr)) {
        const fb15 = await runVideosQuery(VIDEO_SELECT_V15);
        rows = fb15.data;
        vErr = fb15.error;
      }
      if (isMissingColumnError(vErr)) {
        const fb = await runVideosQuery(VIDEO_SELECT_LEGACY);
        rows = fb.data;
        vErr = fb.error;
      }
      if (vErr) {
        return res.status(500).json({ error: "Gagal memuat daftar video event.", detail: vErr.message });
      }

      const evIds = Array.from(new Set((rows || []).map((r) => r.event_id).filter(Boolean)));
      const eventMap = new Map();
      if (evIds.length > 0) {
        const { data: evRows } = await supabase.from("bib_events").select("*").in("id", evIds);
        for (const ev of evRows || []) {
          eventMap.set(String(ev.id), ev);
        }
      }

      const allUniqueVideos = mergeAndFormatVideoRows(rows || [], eventMap);
      const getWibDateForVideo = (v) => {
        if (v?.recorded_at) {
          const d = new Date(v.recorded_at);
          if (Number.isFinite(d.getTime())) {
            const wib = new Date(d.getTime() + 7 * 3600 * 1000);
            return wib.toISOString().slice(0, 10);
          }
        }
        if (/^\d{4}-\d{2}-\d{2}/.test(String(v?.event_date || ""))) {
          return String(v.event_date).slice(0, 10);
        }
        return "";
      };

      const getEffectiveSpotName = (v) => {
        const direct = String(v?.spot_name || v?.folder_path || "").trim();
        if (direct) return direct;
        const ev = eventMap.get(String(v?.event_id));
        const customSp = String(ev?.sync_summary?.custom_spot || "").trim();
        return customSp || "";
      };

      const activeDateSet = new Set();
      const spotSet = new Set();
      const folderSet = new Set();
      let gpsCount = 0;
      let formCount = 0;
      let hiresCount = 0;

      for (const v of allUniqueVideos) {
        const wd = getWibDateForVideo(v);
        if (wd) activeDateSet.add(wd);
        if (/^\d{4}-\d{2}-\d{2}/.test(String(v.event_date || ""))) {
          activeDateSet.add(String(v.event_date).slice(0, 10));
        }
        if (v.spot_name) spotSet.add(v.spot_name);
        if (v.folder_path) folderSet.add(v.folder_path);
        if (v.lat != null && v.lon != null) gpsCount += 1;
        if (v.form || v.has_form_json) formCount += 1;
        if (v.has_hires) hiresCount += 1;
      }

      let dateScoped = allUniqueVideos;
      if (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
        dateScoped = dateScoped.filter((v) => {
          const d1 = getWibDateForVideo(v);
          const d2 = String(v.event_date || "").slice(0, 10);
          return d1 === dateParam || d2 === dateParam;
        });
      } else if (yearParam && /^\d{4}$/.test(yearParam)) {
        dateScoped = dateScoped.filter((v) => {
          const d1 = getWibDateForVideo(v);
          const d2 = String(v.event_date || "").slice(0, 10);
          return d1.startsWith(`${yearParam}-`) || d2.startsWith(`${yearParam}-`);
        });
      }

      const spotCountMap = new Map();
      for (const v of dateScoped) {
        const sp = getEffectiveSpotName(v);
        if (!sp) continue;
        spotCountMap.set(sp, (spotCountMap.get(sp) || 0) + 1);
      }
      const spotCounts = Array.from(spotCountMap.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => a.name.localeCompare(b.name));

      let filtered = dateScoped;
      if (spotFilter) {
        filtered = filtered.filter((v) => getEffectiveSpotName(v).toLowerCase() === spotFilter);
      }
      if (folderFilter) {
        filtered = filtered.filter((v) => String(v.folder_path || "").toLowerCase() === folderFilter);
      }
      if (formOnlyFilter) {
        filtered = filtered.filter((v) => Boolean(v.form));
      }
      if (searchQ) {
        filtered = filtered.filter((v) => {
          const hay = `${v.orig_name} ${v.file_name} ${v.spot_name} ${v.folder_path} ${v.all_bibs} ${v.captured_time} ${v.event_name}`.toLowerCase();
          return hay.includes(searchQ);
        });
      }

      filtered.sort((a, b) => {
        const ta = a.recorded_at ? Date.parse(a.recorded_at) : 0;
        const tb = b.recorded_at ? Date.parse(b.recorded_at) : 0;
        const na = (a.orig_name || a.file_name || "").toLowerCase();
        const nb = (b.orig_name || b.file_name || "").toLowerCase();
        if (sortMode === "form_desc") {
          const fa = a.form?.score ?? -1;
          const fb = b.form?.score ?? -1;
          return (fb - fa) || ((tb || b.id) - (ta || a.id));
        }
        if (sortMode === "time_asc") return (ta || a.id) - (tb || b.id);
        if (sortMode === "name_asc") return na.localeCompare(nb);
        if (sortMode === "name_desc") return nb.localeCompare(na);
        if (sortMode === "dur_desc") return (b.duration_sec || 0) - (a.duration_sec || 0);
        return (tb || b.id) - (ta || a.id);
      });

      const outVideos = pageSizeParam > 0
        ? filtered.slice(offsetParam, offsetParam + pageSizeParam)
        : filtered;
      const hasMore = pageSizeParam > 0
        ? offsetParam + outVideos.length < filtered.length
        : false;

      return res.status(200).json({
        ok: true,
        total: filtered.length,
        total_date_scoped: dateScoped.length,
        total_unfiltered: allUniqueVideos.length,
        offset: offsetParam,
        page_size: pageSizeParam,
        has_more: hasMore,
        gps_count: gpsCount,
        form_count: formCount,
        hires_count: hiresCount,
        active_dates: Array.from(activeDateSet).sort(),
        spot_counts: spotCounts,
        spots: Array.from(spotSet).sort((a, b) => a.localeCompare(b)),
        folders: Array.from(folderSet).sort((a, b) => a.localeCompare(b)),
        videos: outVideos
      });
    }

    // =========================================================================
    // 5D-1. RUNNER AUTH (Login PIN 6 Digit Telegram / Verifikasi Token / Inisialisasi Tamu Tanpa PIN)
    // =========================================================================
    if (route === "runner-auth") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const body = parseJsonBody(req);
      const action = String(body?.action || "pin_login").toLowerCase();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      if (action === "pin_login") {
        const pin = typeof body?.pin === "string" ? body.pin.trim() : "";
        if (!/^\d{6}$/.test(pin)) {
          return res.status(400).json({ error: "PIN pelari harus terdiri dari 6 digit angka." });
        }

        const profile = await findRunnerProfileByPin(supabase, pin);
        if (!profile || !profile.telegram_id) {
          return res.status(401).json({
            error: "PIN salah atau belum diatur. Atur PIN 6 digit dulu lewat menu '🔐 Atur PIN Web' di Bot Telegram."
          });
        }

        const uid = Number(profile.telegram_id);
        const token = makeRunnerToken(uid);
        const { data: activeRunner } = await supabase
          .from("runners")
          .select("*")
          .eq("telegram_id", uid)
          .maybeSingle();

        const snap = profile?.last_run_snapshot || null;
        const hasSnapshot = Boolean(
          snap &&
            (!snap.run_date || snap.run_date === getWibDateStr()) &&
            (Number(snap.total_distance_m || 0) > 0 || Number(snap.elapsed_sec || 0) >= 10)
        );
        const notifPrefs =
          snap?.notif_prefs && typeof snap.notif_prefs === "object"
            ? {
                enabled: snap.notif_prefs.enabled !== false,
                radiusM: Math.max(100, Math.min(1000, Number(snap.notif_prefs.radiusM || 300)))
              }
            : null;

        return res.status(200).json({
          ok: true,
          uid,
          token,
          is_guest: false,
          profile,
          activeRunner: activeRunner || null,
          hasSnapshot,
          notifPrefs
        });
      }

      if (action === "token_login") {
        const uid = Number(body?.uid);
        const rt = typeof body?.rt === "string" ? body.rt.trim() : "";
        if (!uid || !Number.isFinite(uid) || !verifyRunnerToken(uid, rt)) {
          return res.status(401).json({ error: "Sesi pelari tidak valid atau sudah berakhir." });
        }

        const isGuest = isGuestRunnerId(uid);
        const { data: activeRunner } = await supabase
          .from("runners")
          .select("*")
          .eq("telegram_id", uid)
          .maybeSingle();

        if (isGuest) {
          const guestProf = activeRunner
            ? {
                telegram_id: uid,
                name: activeRunner.name || "Pelari Tamu",
                bib: activeRunner.bib || "",
                category: activeRunner.category || "",
                community: activeRunner.community || "",
                gender: activeRunner.gender || "",
                outfit_desc: activeRunner.outfit_desc || "",
                outfit_photo_id: activeRunner.outfit_photo_id || ""
              }
            : null;
          return res.status(200).json({
            ok: true,
            uid,
            token: rt,
            is_guest: true,
            profile: guestProf,
            activeRunner: activeRunner || null,
            hasSnapshot: false
          });
        }

        const { data: profile } = await supabase
          .from("runner_profiles")
          .select("*")
          .eq("telegram_id", uid)
          .maybeSingle();

        const snap = profile?.last_run_snapshot || null;
        const hasSnapshot = Boolean(
          snap &&
            (!snap.run_date || snap.run_date === getWibDateStr()) &&
            (Number(snap.total_distance_m || 0) > 0 || Number(snap.elapsed_sec || 0) >= 10)
        );
        const notifPrefs =
          snap?.notif_prefs && typeof snap.notif_prefs === "object"
            ? {
                enabled: snap.notif_prefs.enabled !== false,
                radiusM: Math.max(100, Math.min(1000, Number(snap.notif_prefs.radiusM || 300)))
              }
            : null;

        return res.status(200).json({
          ok: true,
          uid,
          token: rt,
          is_guest: false,
          profile: profile || null,
          activeRunner: activeRunner || null,
          hasSnapshot,
          notifPrefs
        });
      }

      if (action === "guest_init") {
        // Login Tanpa PIN: inisialisasi sesi pelari sementara (uid negatif, tidak disimpan permanen di runner_profiles)
        let uid = Number(body?.uid);
        let rt = typeof body?.rt === "string" ? body.rt.trim() : "";

        if (!isGuestRunnerId(uid) || !verifyRunnerToken(uid, rt)) {
          uid = generateGuestRunnerId();
          rt = makeRunnerToken(uid);
        }

        const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim().slice(0, 50) : "";
        const bib = typeof body?.bib === "string" ? body.bib.replace(/^#/, "").trim().slice(0, 20) : "";
        const category = typeof body?.category === "string" ? body.category.trim().slice(0, 30) : "";
        const community = typeof body?.community === "string" ? body.community.trim().slice(0, 50) : "";
        const gender = typeof body?.gender === "string" ? body.gender.trim().slice(0, 20) : "";
        const outfitDesc = typeof body?.outfit_desc === "string" ? body.outfit_desc.trim().slice(0, 300) : "";

        let photoVal = typeof body?.existing_photo === "string" ? body.existing_photo.trim() : "";
        if (typeof body?.photo_data_url === "string" && body.photo_data_url.startsWith("data:image/")) {
          photoVal = sanitizeGuestPhotoDataUrl(body.photo_data_url);
        } else if (photoVal && photoVal.startsWith("data:image/")) {
          photoVal = sanitizeGuestPhotoDataUrl(photoVal);
        }

        const guestProfile = {
          telegram_id: uid,
          name: name || "",
          bib,
          category,
          community,
          gender,
          outfit_desc: outfitDesc,
          outfit_photo_id: photoVal,
          is_guest: true
        };

        // Jika tamu sudah sedang aktif di tabel runners, sinkronkan profil terbarunya juga
        const { data: activeRunner } = await supabase
          .from("runners")
          .select("*")
          .eq("telegram_id", uid)
          .maybeSingle();

        let updatedRunner = activeRunner || null;
        if (activeRunner && name) {
          const { data: upd } = await supabase
            .from("runners")
            .update({
              name,
              bib,
              category,
              community,
              gender,
              outfit_desc: outfitDesc,
              outfit_photo_id: photoVal,
              updated_at: nowIso
            })
            .eq("telegram_id", uid)
            .select()
            .maybeSingle();
          updatedRunner = upd || activeRunner;
        }

        return res.status(200).json({
          ok: true,
          uid,
          token: rt,
          is_guest: true,
          profile: guestProfile,
          activeRunner: updatedRunner
        });
      }

      return res.status(400).json({ error: `Aksi runner-auth '${action}' tidak dikenal.` });
    }

    // =========================================================================
    // 5D-2. BROWSER GPS LIVE PUSH KE SERVER (Runner PIN, Runner Tanpa PIN, & Videografer)
    //       Menggunakan algoritma GPX-Guided + OSRM Foot Road-Snap yang sama dengan Telegram!
    // =========================================================================
    if (route === "browser-gps") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const body = parseJsonBody(req);
      const role = String(body?.role || "runner").toLowerCase();
      const action = String(body?.action || "ping").toLowerCase(); // "start" | "continue" | "ping"
      const lat = Number(body?.lat);
      const lng = Number(body?.lng);
      const accuracy = body?.accuracy != null ? Number(body.accuracy) : null;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const baseUrl = getAppBaseUrlFromReq(req);

      if (!isValidLatLng(lat, lng)) {
        return res.status(400).json({ error: "Koordinat GPS browser tidak valid." });
      }

      // Tolak ping melenceng ekstrem (akurasi > 160m saat bergerak)
      if (action === "ping" && Number.isFinite(accuracy) && accuracy > 160) {
        return res.status(200).json({ ok: true, skipped: true, reason: "low_accuracy" });
      }

      const routePolylines = await fetchActiveEventRoutes(supabase);

      // -------------------- A. BROWSER GPS UNTUK VIDEOGRAPHER --------------------
      if (role === "vg") {
        const token = typeof body?.token === "string" ? body.token.trim() : "";
        const auth = await verifyVgToken(supabase, token);
        if (!auth) {
          return res.status(401).json({ error: "Sesi login videografer tidak valid." });
        }
        const vgUid = Number(auth.telegram_id);
        const { data: vg } = await supabase
          .from("videographers")
          .select("*")
          .eq("telegram_id", vgUid)
          .maybeSingle();
        if (!vg) return res.status(404).json({ error: "Profil videografer tidak ditemukan." });

        const isVgTeleLive = Boolean(vg.is_live && Number(vg.live_msg_id) > 0);

        // Mode eksklusif: jika Live Location Telegram sedang aktif dan ini hanya ping rutin, TOLAK ping browser!
        if (action === "ping" && isVgTeleLive) {
          return res.status(200).json({
            ok: true,
            blocked_by_telegram: true,
            active_source: "telegram",
            videographer: vg
          });
        }

        // Switch mulus dari Telegram Live -> GPS Browser tanpa menghapus jarak & rute yang sudah berjalan
        if (action === "switch" && vg.is_live && vg.lat != null && vg.lng != null) {
          const prevSnap = parseSnapshotObj(vg.last_run_snapshot);
          const nextSnap = isVgTeleLive
            ? {
                ...prevSnap,
                session_msg_id: vg.live_msg_id,
                live_expires_at: vg.live_expires_at || null,
                last_lat: vg.lat,
                last_lng: vg.lng,
                last_live_at: vg.live_updated_at || nowIso
              }
            : prevSnap;

          const startSnapped = await snapPointToRoadOrSidewalk(lat, lng, routePolylines);
          const { data: updated, error: uErr } = await supabase
            .from("videographers")
            .update({
              lat: startSnapped.lat,
              lng: startSnapped.lng,
              live_msg_id: BROWSER_GPS_MSG_ID,
              live_expires_at: null,
              is_live: true,
              is_paused: false,
              paused_at: null,
              live_updated_at: nowIso,
              last_run_snapshot: nextSnap,
              updated_at: nowIso
            })
            .eq("telegram_id", vgUid)
            .select()
            .maybeSingle();
          if (uErr) return res.status(500).json({ error: "Gagal mengalihkan ke GPS Browser.", detail: uErr.message });

          if (isVgTeleLive) {
            await sendTgHtmlMessage(
              vgUid,
              "🌐 <b>Mode GPS Dialihkan ke GPS Browser HP</b>\n\nLive Location Telegram kamu sudah <b>dinonaktifkan dari peta</b> agar tidak duplikat titik. Silakan tekan <i>Stop Sharing</i> pada pesan Live Location di Telegram agar hemat baterai."
            );
          }
          await checkAndNotifyRunnersNearLiveVg(supabase, updated || vg, startSnapped.lat, startSnapped.lng, baseUrl).catch(() => {});
          return res.status(200).json({ ok: true, switched: true, active_source: "browser", videographer: updated });
        }

        if (action === "start" || action === "continue" || action === "switch" || !vg.is_live || vg.lat == null || vg.lng == null) {
          const snap = parseSnapshotObj(vg.last_run_snapshot);
          const isContinue =
            action === "continue" &&
            (Number(snap.total_distance_m || 0) > 0 || Number(snap.elapsed_sec || 0) > 0);

          const startSnapped = await snapPointToRoadOrSidewalk(lat, lng, routePolylines);
          const startLat = startSnapped.lat;
          const startLng = startSnapped.lng;

          const savedSnapWithOldTele = isVgTeleLive
            ? {
                ...snap,
                session_msg_id: vg.live_msg_id,
                live_expires_at: vg.live_expires_at || null,
                last_lat: vg.lat,
                last_lng: vg.lng,
                last_live_at: vg.live_updated_at || nowIso
              }
            : null;

          const patch = isContinue
            ? {
                lat: startLat,
                lng: startLng,
                total_distance_m: Math.max(0, Number(snap.total_distance_m || 0)),
                avg_pace_sec: Number(snap.avg_pace_sec || 0),
                started_at: new Date(nowMs - Math.max(0, Number(snap.elapsed_sec || 0)) * 1000).toISOString(),
                is_paused: false,
                paused_at: null,
                total_paused_sec: 0,
                is_live: true,
                live_msg_id: BROWSER_GPS_MSG_ID,
                live_expires_at: null,
                ...(savedSnapWithOldTele ? { last_run_snapshot: savedSnapWithOldTele } : {}),
                live_updated_at: nowIso,
                updated_at: nowIso
              }
            : {
                lat: startLat,
                lng: startLng,
                total_distance_m: 0,
                avg_pace_sec: 0,
                started_at: nowIso,
                is_paused: false,
                paused_at: null,
                total_paused_sec: 0,
                is_live: true,
                live_msg_id: BROWSER_GPS_MSG_ID,
                live_expires_at: null,
                ...(savedSnapWithOldTele ? { last_run_snapshot: savedSnapWithOldTele } : {}),
                live_updated_at: nowIso,
                updated_at: nowIso
              };

          const { data: updated, error: uErr } = await supabase
            .from("videographers")
            .update(patch)
            .eq("telegram_id", vgUid)
            .select()
            .maybeSingle();
          if (uErr) return res.status(500).json({ error: "Gagal memulai live GPS videografer.", detail: uErr.message });

          await supabase.from("vg_track_points").delete().eq("telegram_id", vgUid);
          if (isContinue && Array.isArray(snap.track_points) && snap.track_points.length > 0) {
            const rows = snap.track_points.slice(-400).map((pt) => ({
              telegram_id: vgUid,
              lat: Number(pt[0]),
              lng: Number(pt[1]),
              recorded_at: nowIso
            }));
            rows.push({ telegram_id: vgUid, lat: startLat, lng: startLng, recorded_at: nowIso });
            await supabase.from("vg_track_points").insert(rows);
          } else {
            await supabase.from("vg_track_points").insert({
              telegram_id: vgUid,
              lat: startLat,
              lng: startLng,
              recorded_at: nowIso
            });
          }

          if (isVgTeleLive) {
            await sendTgHtmlMessage(
              vgUid,
              "🌐 <b>Mode GPS Dialihkan ke GPS Browser HP</b>\n\nLive Location Telegram kamu sudah <b>dinonaktifkan dari peta</b> agar tidak duplikat titik. Silakan tekan <i>Stop Sharing</i> di Telegram agar hemat baterai."
            );
          }

          await checkAndNotifyRunnersNearLiveVg(supabase, updated || vg, startLat, startLng, baseUrl).catch(() => {});
          return res.status(200).json({ ok: true, active_source: "browser", videographer: updated, started: true });
        }

        // VG Ping update (hanya jika sedang di mode Browser GPS)
        if (vg.is_paused) {
          return res.status(200).json({ ok: true, paused: true, active_source: "browser", videographer: vg });
        }

        const { data: recentPts } = await supabase
          .from("vg_track_points")
          .select("lat, lng, recorded_at")
          .eq("telegram_id", vgUid)
          .order("id", { ascending: false })
          .limit(3);

        const prev2 =
          Array.isArray(recentPts) && recentPts.length >= 2
            ? { lat: recentPts[1].lat, lng: recentPts[1].lng }
            : null;
        const lastMoveMs =
          Array.isArray(recentPts) && recentPts[0]?.recorded_at
            ? new Date(recentPts[0].recorded_at).getTime()
            : vg.live_updated_at
              ? new Date(vg.live_updated_at).getTime()
              : nowMs;
        const moveDtSec = Math.max(1, (nowMs - lastMoveMs) / 1000);

        let totalDistM = Number(vg.total_distance_m || 0);
        let totalPausedSec = Number(vg.total_paused_sec || 0);
        let nextLat = vg.lat;
        let nextLng = vg.lng;

        const rawDistM = haversineMeters(vg.lat, vg.lng, lat, lng);
        const speedMps = rawDistM / Math.max(1, moveDtSec);
        if (rawDistM >= 6 && speedMps <= 16 && rawDistM <= 2500) {
          const aligned = await alignSegmentToRoad(vg.lat, vg.lng, lat, lng, prev2, {
            stuckSec: moveDtSec,
            forceRecover: false,
            routePolylines
          });
          if (!aligned.rejected) {
            const segDistM = Number.isFinite(aligned.distanceM) ? aligned.distanceM : rawDistM;
            if (segDistM >= 6) {
              if (moveDtSec > 25 && segDistM / moveDtSec < 0.55) {
                const estMoveSec = Math.min(moveDtSec, Math.max(4, segDistM / 2.2));
                totalPausedSec += Math.max(0, moveDtSec - estMoveSec);
              }
              totalDistM += segDistM;
              nextLat = aligned.finalLat;
              nextLng = aligned.finalLng;
              const rowsToInsert = aligned.points.map((pt) => ({
                telegram_id: vgUid,
                lat: pt.lat,
                lng: pt.lng,
                recorded_at: nowIso
              }));
              if (rowsToInsert.length > 0) {
                await supabase.from("vg_track_points").insert(rowsToInsert);
              }
            }
          }
        }

        const activeElapsedSec = Math.max(
          1,
          calcActiveElapsedSec({ ...vg, total_paused_sec: totalPausedSec }, nowMs)
        );
        const avgPaceSec = totalDistM >= 50 ? activeElapsedSec / (totalDistM / 1000) : 0;

        const { data: updatedVg } = await supabase
          .from("videographers")
          .update({
            lat: nextLat,
            lng: nextLng,
            total_distance_m: totalDistM,
            total_paused_sec: totalPausedSec,
            avg_pace_sec: avgPaceSec,
            is_live: true,
            live_msg_id: BROWSER_GPS_MSG_ID,
            live_updated_at: nowIso,
            updated_at: nowIso
          })
          .eq("telegram_id", vgUid)
          .select()
          .maybeSingle();

        await checkAndNotifyRunnersNearLiveVg(supabase, updatedVg || vg, nextLat, nextLng, baseUrl).catch(() => {});
        return res.status(200).json({ ok: true, videographer: updatedVg || vg });
      }

      // -------------------- B. BROWSER GPS UNTUK RUNNER (PIN TELEGRAM & TAMU TANPA PIN) --------------------
      const uid = Number(body?.uid);
      const rt = typeof body?.rt === "string" ? body.rt.trim() : "";
      if (!uid || !Number.isFinite(uid) || !verifyRunnerToken(uid, rt)) {
        return res.status(401).json({ error: "Sesi pelari tidak terverifikasi. Masuk ulang terlebih dahulu." });
      }

      const isGuest = isGuestRunnerId(uid);
      const [{ data: existingRunner }, { data: savedProf }] = await Promise.all([
        supabase.from("runners").select("*").eq("telegram_id", uid).maybeSingle(),
        isGuest
          ? Promise.resolve({ data: null })
          : supabase.from("runner_profiles").select("*").eq("telegram_id", uid).maybeSingle()
      ]);

      const incomingProf = body?.profile && typeof body.profile === "object" ? body.profile : {};
      const resolvedName =
        (typeof incomingProf.name === "string" && incomingProf.name.trim().slice(0, 50)) ||
        savedProf?.name ||
        existingRunner?.name ||
        (isGuest ? "Pelari Tamu" : "Runner");
      const resolvedBib =
        typeof incomingProf.bib === "string"
          ? incomingProf.bib.replace(/^#/, "").trim().slice(0, 20)
          : savedProf?.bib ?? existingRunner?.bib ?? "";
      const resolvedCat =
        typeof incomingProf.category === "string"
          ? incomingProf.category.trim().slice(0, 30)
          : savedProf?.category ?? existingRunner?.category ?? "";
      const resolvedComm =
        typeof incomingProf.community === "string"
          ? incomingProf.community.trim().slice(0, 50)
          : savedProf?.community ?? existingRunner?.community ?? "";
      const resolvedGender =
        typeof incomingProf.gender === "string"
          ? incomingProf.gender.trim().slice(0, 20)
          : savedProf?.gender ?? existingRunner?.gender ?? "";
      const resolvedOutfit =
        typeof incomingProf.outfit_desc === "string"
          ? incomingProf.outfit_desc.trim().slice(0, 300)
          : savedProf?.outfit_desc ?? existingRunner?.outfit_desc ?? "";

      let resolvedPhoto = savedProf?.outfit_photo_id || existingRunner?.outfit_photo_id || "";
      if (isGuest && typeof incomingProf.outfit_photo_id === "string" && incomingProf.outfit_photo_id.startsWith("data:image/")) {
        resolvedPhoto = sanitizeGuestPhotoDataUrl(incomingProf.outfit_photo_id);
      }

      const isRunnerTeleLive = Boolean(
        existingRunner &&
          existingRunner.is_active &&
          existingRunner.lat != null &&
          existingRunner.lng != null &&
          Number(existingRunner.session_msg_id) > 0
      );

      // Mode eksklusif: jika Live Location Telegram sedang aktif dan ini hanya ping browser rutin -> TOLAK!
      if (action === "ping" && isRunnerTeleLive) {
        return res.status(200).json({
          ok: true,
          blocked_by_telegram: true,
          active_source: "telegram",
          activeRunner: existingRunner
        });
      }

      // Switch mulus dari Telegram Live -> GPS Browser tanpa menghapus jarak & rute yang sudah berjalan
      if (action === "switch" && existingRunner && existingRunner.lat != null && existingRunner.lng != null) {
        if (!isGuest && isRunnerTeleLive && savedProf) {
          const prevSnap = parseSnapshotObj(savedProf.last_run_snapshot);
          const nextSnap = {
            ...prevSnap,
            session_msg_id: existingRunner.session_msg_id,
            live_expires_at: existingRunner.live_expires_at || null,
            last_lat: existingRunner.lat,
            last_lng: existingRunner.lng,
            last_live_at: existingRunner.updated_at || nowIso
          };
          await supabase
            .from("runner_profiles")
            .update({ last_run_snapshot: nextSnap, updated_at: nowIso })
            .eq("telegram_id", uid);
        }

        const startSnapped = await snapPointToRoadOrSidewalk(lat, lng, routePolylines);
        const { data: switchedR, error: swErr } = await supabase
          .from("runners")
          .update({
            lat: startSnapped.lat,
            lng: startSnapped.lng,
            session_msg_id: BROWSER_GPS_MSG_ID,
            live_expires_at: null,
            is_active: true,
            is_paused: false,
            paused_at: null,
            updated_at: nowIso
          })
          .eq("telegram_id", uid)
          .select()
          .maybeSingle();
        if (swErr) {
          return res.status(500).json({ error: "Gagal beralih ke GPS Browser.", detail: swErr.message });
        }

        if (!isGuest && isRunnerTeleLive) {
          await sendTgHtmlMessage(
            uid,
            "🌐 <b>Mode GPS Dialihkan ke GPS Browser HP</b>\n\nLive Location Telegram kamu sudah <b>dinonaktifkan dari peta</b> agar tidak duplikat titik. Silakan tekan <i>Stop Sharing</i> pada pesan Live Location di Telegram agar hemat baterai."
          );
        }
        return res.status(200).json({
          ok: true,
          switched: true,
          active_source: "browser",
          activeRunner: switchedR || existingRunner
        });
      }

      if (action === "start" || action === "continue" || action === "switch" || !existingRunner || existingRunner.lat == null || existingRunner.lng == null) {
        const snap = !isGuest ? parseSnapshotObj(savedProf?.last_run_snapshot) : null;
        const isContinue =
          action === "continue" &&
          snap &&
          (Number(snap.total_distance_m || 0) > 0 || Number(snap.elapsed_sec || 0) > 0);

        const startSnapped = await snapPointToRoadOrSidewalk(lat, lng, routePolylines);
        const startLat = startSnapped.lat;
        const startLng = startSnapped.lng;

        if (!isGuest && isRunnerTeleLive && savedProf) {
          const nextSnap = {
            ...(snap || {}),
            session_msg_id: existingRunner.session_msg_id,
            live_expires_at: existingRunner.live_expires_at || null,
            last_lat: existingRunner.lat,
            last_lng: existingRunner.lng,
            last_live_at: existingRunner.updated_at || nowIso
          };
          await supabase
            .from("runner_profiles")
            .update({ last_run_snapshot: nextSnap, updated_at: nowIso })
            .eq("telegram_id", uid);
        }

        const runnerPayload = isContinue
          ? {
              telegram_id: uid,
              name: resolvedName,
              bib: resolvedBib,
              category: resolvedCat,
              community: resolvedComm,
              gender: resolvedGender,
              outfit_desc: resolvedOutfit,
              outfit_photo_id: resolvedPhoto,
              lat: startLat,
              lng: startLng,
              total_distance_m: Math.max(0, Number(snap.total_distance_m || 0)),
              avg_pace_sec: Number(snap.avg_pace_sec || 0),
              started_at: new Date(nowMs - Math.max(0, Number(snap.elapsed_sec || 0)) * 1000).toISOString(),
              is_paused: false,
              paused_at: null,
              total_paused_sec: 0,
              session_msg_id: BROWSER_GPS_MSG_ID,
              live_expires_at: null,
              is_active: true,
              updated_at: nowIso
            }
          : {
              telegram_id: uid,
              name: resolvedName,
              bib: resolvedBib,
              category: resolvedCat,
              community: resolvedComm,
              gender: resolvedGender,
              outfit_desc: resolvedOutfit,
              outfit_photo_id: resolvedPhoto,
              is_met: false,
              met_at: null,
              lat: startLat,
              lng: startLng,
              total_distance_m: 0,
              avg_pace_sec: 0,
              started_at: nowIso,
              is_paused: false,
              paused_at: null,
              total_paused_sec: 0,
              session_msg_id: BROWSER_GPS_MSG_ID,
              live_expires_at: null,
              is_active: true,
              updated_at: nowIso
            };

        const { data: savedR, error: upErr } = await supabase
          .from("runners")
          .upsert(runnerPayload, { onConflict: "telegram_id" })
          .select()
          .maybeSingle();
        if (upErr) {
          return res.status(500).json({ error: "Gagal memulai live GPS browser.", detail: upErr.message });
        }

        await supabase.from("track_points").delete().eq("telegram_id", uid);
        if (isContinue && Array.isArray(snap.track_points) && snap.track_points.length > 0) {
          const restoreRows = snap.track_points.slice(-400).map((pt) => ({
            telegram_id: uid,
            lat: Number(pt[0]),
            lng: Number(pt[1]),
            recorded_at: nowIso
          }));
          restoreRows.push({ telegram_id: uid, lat: startLat, lng: startLng, recorded_at: nowIso });
          await supabase.from("track_points").insert(restoreRows);
        } else {
          await supabase.from("track_points").insert({
            telegram_id: uid,
            lat: startLat,
            lng: startLng,
            recorded_at: nowIso
          });
        }

        if (!isGuest) {
          await supabase.from("daily_logs").upsert(
            {
              run_date: getWibDateStr(),
              telegram_id: uid,
              chat_id: uid,
              name: resolvedName,
              bib: resolvedBib,
              community: resolvedComm,
              has_tracked: true,
              updated_at: nowIso
            },
            { onConflict: "run_date,telegram_id" }
          );

          if (isRunnerTeleLive) {
            await sendTgHtmlMessage(
              uid,
              "🌐 <b>Mode GPS Dialihkan ke GPS Browser HP</b>\n\nLive Location Telegram kamu sudah <b>dinonaktifkan dari peta</b> agar tidak duplikat titik. Silakan tekan <i>Stop Sharing</i> di Telegram agar hemat baterai."
            );
          }
        }

        const runnerForAlert = savedR || runnerPayload;
        await Promise.all([
          notifyVideographersRunnerStartedLive(supabase, runnerForAlert, baseUrl),
          !isGuest ? checkAndNotifyRunnerNearVideographer(supabase, runnerForAlert, startLat, startLng, baseUrl) : Promise.resolve(false),
          checkAndNotifyVideographersRunnerNear(supabase, runnerForAlert, startLat, startLng, baseUrl)
        ]).catch((e) => console.error("browser-gps start alerts error:", e?.message || e));

        return res.status(200).json({ ok: true, active_source: "browser", activeRunner: savedR || runnerPayload, started: true });
      }

      // Runner Ping Update
      if (existingRunner.is_paused) {
        return res.status(200).json({ ok: true, paused: true, active_source: "browser", activeRunner: existingRunner });
      }

      const { data: recentPts } = await supabase
        .from("track_points")
        .select("lat, lng, recorded_at")
        .eq("telegram_id", uid)
        .order("id", { ascending: false })
        .limit(3);

      const prev2 =
        Array.isArray(recentPts) && recentPts.length >= 2
          ? { lat: recentPts[1].lat, lng: recentPts[1].lng }
          : null;
      const lastMoveMs =
        Array.isArray(recentPts) && recentPts[0]?.recorded_at
          ? new Date(recentPts[0].recorded_at).getTime()
          : existingRunner.updated_at
            ? new Date(existingRunner.updated_at).getTime()
            : nowMs;
      const moveDtSec = Math.max(1, (nowMs - lastMoveMs) / 1000);

      let totalDistM = Number(existingRunner.total_distance_m || 0);
      let totalPausedSec = Number(existingRunner.total_paused_sec || 0);
      let nextLat = existingRunner.lat;
      let nextLng = existingRunner.lng;

      const rawDistM = haversineMeters(existingRunner.lat, existingRunner.lng, lat, lng);
      const speedMps = rawDistM / Math.max(1, moveDtSec);
      const forceRecover = moveDtSec >= 24;

      if (rawDistM >= 6 && speedMps <= 12 && rawDistM <= 2500) {
        const aligned = await alignSegmentToRoad(existingRunner.lat, existingRunner.lng, lat, lng, prev2, {
          stuckSec: moveDtSec,
          forceRecover,
          routePolylines
        });

        if (!aligned.rejected) {
          const segDistM = Number.isFinite(aligned.distanceM) ? aligned.distanceM : rawDistM;
          if (segDistM >= 6) {
            if (moveDtSec > 25 && segDistM / moveDtSec < 0.55) {
              const estMoveSec = Math.min(moveDtSec, Math.max(4, segDistM / 2.2));
              totalPausedSec += Math.max(0, moveDtSec - estMoveSec);
            }
            totalDistM += segDistM;
            nextLat = aligned.finalLat;
            nextLng = aligned.finalLng;
            const rowsToInsert = aligned.points.map((pt) => ({
              telegram_id: uid,
              lat: pt.lat,
              lng: pt.lng,
              recorded_at: nowIso
            }));
            if (rowsToInsert.length > 0) {
              await supabase.from("track_points").insert(rowsToInsert);
            }
          }
        }
      }

      const activeElapsedSec = Math.max(
        1,
        calcActiveElapsedSec({ ...existingRunner, total_paused_sec: totalPausedSec }, nowMs)
      );
      const avgPaceSec = totalDistM >= 50 ? activeElapsedSec / (totalDistM / 1000) : 0;

      const { data: updatedRunner } = await supabase
        .from("runners")
        .update({
          lat: nextLat,
          lng: nextLng,
          total_distance_m: totalDistM,
          total_paused_sec: totalPausedSec,
          avg_pace_sec: avgPaceSec,
          session_msg_id: BROWSER_GPS_MSG_ID,
          is_active: true,
          updated_at: nowIso
        })
        .eq("telegram_id", uid)
        .select()
        .maybeSingle();

      const runnerForNear = updatedRunner || {
        ...existingRunner,
        lat: nextLat,
        lng: nextLng,
        is_active: true,
        is_paused: false
      };
      await Promise.all([
        !isGuest ? checkAndNotifyRunnerNearVideographer(supabase, runnerForNear, nextLat, nextLng, baseUrl) : Promise.resolve(false),
        checkAndNotifyVideographersRunnerNear(supabase, runnerForNear, nextLat, nextLng, baseUrl)
      ]).catch(() => {});

      return res.status(200).json({ ok: true, activeRunner: runnerForNear });
    }

    // =========================================================================
    // 5D. RUNNER SELF-CONTROL (Start/Stop/Pause/Resume/Continue + Edit Profil & Foto dari Web)
    //     Mendukung Pelari Telegram (via Bot/PIN) DAN Pelari Sementara (Tanpa PIN)
    // =========================================================================
    if (route === "runner-self") {
      const body = req.method === "GET" ? {} : parseJsonBody(req);
      const uidRaw = req.method === "GET" ? req.query?.uid : body?.uid;
      const rtRaw = req.method === "GET" ? req.query?.rt : body?.rt;
      const uid = Number(uidRaw);

      if (!uid || !Number.isFinite(uid) || !verifyRunnerToken(uid, rtRaw)) {
        return res.status(401).json({
          error: "Sesi pelari tidak terverifikasi. Buka Web Tracking langsung dari tombol di Bot Telegram."
        });
      }

      const action = req.method === "GET" ? "status" : String(body?.action || "status").toLowerCase();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const baseUrl = getAppBaseUrlFromReq(req);

      const isGuest = isGuestRunnerId(uid);
      const [{ data: profile }, { data: activeRunner }] = await Promise.all([
        isGuest
          ? Promise.resolve({ data: null })
          : supabase.from("runner_profiles").select("*").eq("telegram_id", uid).maybeSingle(),
        supabase.from("runners").select("*").eq("telegram_id", uid).maybeSingle()
      ]);

      if (action === "status") {
        if (isGuest) {
          return res.status(200).json({
            ok: true,
            is_guest: true,
            profile: activeRunner
              ? {
                  telegram_id: uid,
                  name: activeRunner.name || "",
                  bib: activeRunner.bib || "",
                  category: activeRunner.category || "",
                  community: activeRunner.community || "",
                  gender: activeRunner.gender || "",
                  outfit_desc: activeRunner.outfit_desc || "",
                  outfit_photo_id: activeRunner.outfit_photo_id || ""
                }
              : null,
            activeRunner: activeRunner || null,
            hasReusableLive: false,
            hasSnapshot: false,
            hasWebPin: false,
            notifPrefs: null
          });
        }

        const reusable = await findReusableLiveLocationForUser(supabase, uid, nowMs);
        const snap = profile?.last_run_snapshot || null;
        const hasSnapshot = Boolean(
          snap &&
            (!snap.run_date || snap.run_date === getWibDateStr()) &&
            (Number(snap.total_distance_m || 0) > 0 || Number(snap.elapsed_sec || 0) >= 10)
        );
        const notifPrefs =
          snap?.notif_prefs && typeof snap.notif_prefs === "object"
            ? {
                enabled: snap.notif_prefs.enabled !== false,
                radiusM: Math.max(100, Math.min(1000, Number(snap.notif_prefs.radiusM || 300)))
              }
            : null;
        return res.status(200).json({
          ok: true,
          is_guest: false,
          profile: profile || null,
          activeRunner: activeRunner || null,
          hasReusableLive: Boolean(reusable),
          hasSnapshot,
          hasWebPin: Boolean(snap?.web_pin && /^\d{6}$/.test(String(snap.web_pin))),
          notifPrefs
        });
      }

      if (action === "update_notif_prefs") {
        if (isGuest) {
          return res.status(200).json({ ok: true, is_guest: true });
        }
        const enabled = body?.enabled !== false;
        const radiusM = Math.max(100, Math.min(1000, Math.round(Number(body?.radiusM || 300))));
        const prevSnap =
          profile?.last_run_snapshot && typeof profile.last_run_snapshot === "object"
            ? profile.last_run_snapshot
            : {};
        const nextSnap = {
          ...prevSnap,
          notif_prefs: { enabled, radiusM }
        };

        await supabase.from("runner_profiles").upsert(
          {
            telegram_id: uid,
            name: profile?.name || activeRunner?.name || "Runner",
            bib: profile?.bib || activeRunner?.bib || "",
            category: profile?.category || activeRunner?.category || "",
            community: profile?.community || activeRunner?.community || "",
            gender: profile?.gender || activeRunner?.gender || "",
            outfit_desc: profile?.outfit_desc || activeRunner?.outfit_desc || "",
            outfit_photo_id: profile?.outfit_photo_id || activeRunner?.outfit_photo_id || "",
            profile_completed: true,
            last_run_snapshot: nextSnap,
            updated_at: nowIso
          },
          { onConflict: "telegram_id" }
        );

        return res.status(200).json({
          ok: true,
          notifPrefs: { enabled, radiusM }
        });
      }

      if (action === "update_profile") {
        const nextName =
          typeof body?.name === "string" && body.name.trim()
            ? body.name.trim().slice(0, 50)
            : profile?.name || activeRunner?.name || "Runner";
        const nextBib =
          typeof body?.bib === "string"
            ? body.bib.replace(/^#/, "").trim().slice(0, 20)
            : profile?.bib || "";
        const nextCategory =
          typeof body?.category === "string"
            ? body.category.trim().slice(0, 30)
            : profile?.category || "";
        const nextCommunity =
          typeof body?.community === "string"
            ? body.community.trim().slice(0, 50)
            : profile?.community || "";
        const nextGender =
          typeof body?.gender === "string"
            ? body.gender.trim().slice(0, 20)
            : profile?.gender || "";
        const nextOutfit =
          typeof body?.outfit_desc === "string"
            ? body.outfit_desc.trim().slice(0, 300)
            : profile?.outfit_desc || "";

        let nextPhotoId =
          (typeof body?.existing_photo === "string" && body.existing_photo.trim()) ||
          profile?.outfit_photo_id ||
          activeRunner?.outfit_photo_id ||
          "";

        if (isGuest) {
          if (typeof body?.photo_data_url === "string" && body.photo_data_url.startsWith("data:image/")) {
            nextPhotoId = sanitizeGuestPhotoDataUrl(body.photo_data_url);
          } else if (nextPhotoId.startsWith("data:image/")) {
            nextPhotoId = sanitizeGuestPhotoDataUrl(nextPhotoId);
          }

          const guestProf = {
            telegram_id: uid,
            name: nextName,
            bib: nextBib,
            category: nextCategory,
            community: nextCommunity,
            gender: nextGender,
            outfit_desc: nextOutfit,
            outfit_photo_id: nextPhotoId,
            is_guest: true
          };

          let updatedRunner = activeRunner || null;
          if (activeRunner) {
            const { data: updR } = await supabase
              .from("runners")
              .update({
                name: nextName,
                bib: nextBib,
                category: nextCategory,
                community: nextCommunity,
                gender: nextGender,
                outfit_desc: nextOutfit,
                outfit_photo_id: nextPhotoId
              })
              .eq("telegram_id", uid)
              .select()
              .maybeSingle();
            updatedRunner = updR || activeRunner;
          }

          return res.status(200).json({
            ok: true,
            is_guest: true,
            profile: guestProf,
            activeRunner: updatedRunner
          });
        }

        if (typeof body?.photo_data_url === "string" && body.photo_data_url.startsWith("data:image/")) {
          const uploadedId = await uploadPhotoViaTelegram(
            uid,
            body.photo_data_url,
            "📸 Foto outfit pelari diperbarui langsung dari website."
          );
          if (uploadedId) nextPhotoId = uploadedId;
        }

        // Opsional: atur / ubah PIN Web 6 digit langsung dari modal Edit Profil (khusus Pelari Telegram)
        let nextSnapObj = profile?.last_run_snapshot
          ? { ...parseSnapshotObj(profile.last_run_snapshot) }
          : null;
        let pinUpdated = false;
        if (typeof body?.web_pin === "string" && body.web_pin.trim() !== "") {
          const cleanPin = body.web_pin.replace(/\s+/g, "");
          if (!/^\d{6}$/.test(cleanPin)) {
            return res.status(400).json({ error: "PIN Web harus tepat 6 digit angka (contoh: 270603)." });
          }
          const conflict = await findRunnerProfileByPin(supabase, cleanPin, uid);
          if (conflict) {
            return res.status(409).json({ error: "PIN 6 digit tersebut sudah dipakai pelari lain. Pilih kombinasi angka lain." });
          }
          nextSnapObj = { ...(nextSnapObj || {}), web_pin: cleanPin };
          pinUpdated = true;
        }

        const profileRow = {
          telegram_id: uid,
          name: nextName,
          bib: nextBib,
          category: nextCategory,
          community: nextCommunity,
          gender: nextGender,
          outfit_desc: nextOutfit,
          outfit_photo_id: nextPhotoId,
          profile_completed: true,
          ...(nextSnapObj ? { last_run_snapshot: nextSnapObj } : {}),
          updated_at: nowIso
        };

        const { data: savedProf, error: pErr } = await supabase
          .from("runner_profiles")
          .upsert(profileRow, { onConflict: "telegram_id" })
          .select()
          .maybeSingle();
        if (pErr) {
          return res.status(500).json({ error: "Gagal menyimpan profil pelari.", detail: pErr.message });
        }

        let updatedRunner = activeRunner || null;
        if (activeRunner) {
          const { data: updR } = await supabase
            .from("runners")
            .update({
              name: nextName,
              bib: nextBib,
              category: nextCategory,
              community: nextCommunity,
              gender: nextGender,
              outfit_desc: nextOutfit,
              outfit_photo_id: nextPhotoId
            })
            .eq("telegram_id", uid)
            .select()
            .maybeSingle();
          updatedRunner = updR || activeRunner;
        }

        return res.status(200).json({
          ok: true,
          profile: savedProf || profileRow,
          activeRunner: updatedRunner,
          pinUpdated
        });
      }

      if (action === "switch_to_telegram") {
        if (isGuest) {
          return res.status(400).json({ error: "Pelari Tanpa PIN tidak terhubung ke Telegram." });
        }
        const reusable = await findReusableLiveLocationForUser(supabase, uid, nowMs);
        if (activeRunner && activeRunner.lat != null && activeRunner.lng != null) {
          const nextMsgId = reusable ? reusable.session_msg_id : null;
          const { data: updatedR } = await supabase
            .from("runners")
            .update({
              session_msg_id: nextMsgId,
              live_expires_at: reusable?.live_expires_at || null,
              updated_at: nowIso
            })
            .eq("telegram_id", uid)
            .select()
            .maybeSingle();

          return res.status(200).json({
            ok: true,
            active_source: "telegram",
            needs_live_loc: !reusable,
            activeRunner: updatedR || activeRunner
          });
        }
        return res.status(200).json({
          ok: true,
          active_source: "telegram",
          needs_live_loc: !reusable,
          activeRunner: activeRunner || null
        });
      }

      if (action === "pause") {
        if (!activeRunner || activeRunner.lat == null) {
          return res.status(400).json({ error: "Tidak ada sesi tracking aktif untuk di-pause." });
        }
        const { data: updated, error: uErr } = await supabase
          .from("runners")
          .update({ is_paused: true, paused_at: nowIso, updated_at: nowIso })
          .eq("telegram_id", uid)
          .select()
          .maybeSingle();
        if (uErr) return res.status(500).json({ error: "Gagal pause tracking.", detail: uErr.message });
        return res.status(200).json({ ok: true, activeRunner: updated });
      }

      if (action === "resume") {
        if (!activeRunner || activeRunner.lat == null) {
          return res.status(400).json({ error: "Sesi tracking tidak ditemukan." });
        }
        const extraPauseSec =
          activeRunner.is_paused && activeRunner.paused_at
            ? Math.max(0, (nowMs - new Date(activeRunner.paused_at).getTime()) / 1000)
            : 0;
        const nextPausedSec = Number(activeRunner.total_paused_sec || 0) + extraPauseSec;

        const { data: updated, error: uErr } = await supabase
          .from("runners")
          .update({
            is_paused: false,
            paused_at: null,
            total_paused_sec: nextPausedSec,
            updated_at: nowIso
          })
          .eq("telegram_id", uid)
          .select()
          .maybeSingle();
        if (uErr) return res.status(500).json({ error: "Gagal melanjutkan tracking.", detail: uErr.message });

        await touchLastTrackPoint(supabase, "track_points", uid, nowIso);
        if (!isGuest) {
          await supabase.from("user_sessions").upsert(
            { telegram_id: uid, role: "runner", bot_state: "just_resumed", updated_at: nowIso },
            { onConflict: "telegram_id" }
          );
        }
        return res.status(200).json({ ok: true, activeRunner: updated });
      }

      if (action === "start" || action === "continue") {
        const reusable = await findReusableLiveLocationForUser(supabase, uid, nowMs);
        if (!reusable) {
          return res.status(400).json({
            ok: false,
            needs_live_loc: true,
            error: "Live Location di Telegram belum aktif. Buka Bot Telegram → kirim Share My Live Location terlebih dahulu."
          });
        }

        const routePolylines = await fetchActiveEventRoutes(supabase);
        const snap = profile?.last_run_snapshot || null;
        const isContinue =
          action === "continue" &&
          snap &&
          (Number(snap.total_distance_m || 0) > 0 || Number(snap.elapsed_sec || 0) > 0);

        const startSnapped = await snapPointToRoadOrSidewalk(reusable.last_lat, reusable.last_lng, routePolylines);
        const startLat = startSnapped.lat;
        const startLng = startSnapped.lng;

        let runnerPayload;
        if (isContinue) {
          const elapsedSec = Math.max(0, Number(snap.elapsed_sec || 0));
          const totalDistM = Math.max(0, Number(snap.total_distance_m || 0));
          const syntheticStartIso = new Date(nowMs - elapsedSec * 1000).toISOString();
          runnerPayload = {
            telegram_id: uid,
            name: profile?.name || activeRunner?.name || "Runner",
            bib: profile?.bib || "",
            category: profile?.category || "",
            community: profile?.community || "",
            gender: profile?.gender || "",
            outfit_desc: profile?.outfit_desc || "",
            outfit_photo_id: profile?.outfit_photo_id || "",
            lat: startLat,
            lng: startLng,
            total_distance_m: totalDistM,
            avg_pace_sec: Number(snap.avg_pace_sec || 0),
            started_at: syntheticStartIso,
            is_paused: false,
            paused_at: null,
            total_paused_sec: 0,
            session_msg_id: reusable.session_msg_id,
            live_expires_at: reusable.live_expires_at || null,
            is_active: true,
            updated_at: nowIso
          };
        } else {
          runnerPayload = {
            telegram_id: uid,
            name: profile?.name || activeRunner?.name || "Runner",
            bib: profile?.bib || "",
            category: profile?.category || "",
            community: profile?.community || "",
            gender: profile?.gender || "",
            outfit_desc: profile?.outfit_desc || "",
            outfit_photo_id: profile?.outfit_photo_id || "",
            is_met: false,
            met_at: null,
            lat: startLat,
            lng: startLng,
            total_distance_m: 0,
            avg_pace_sec: 0,
            started_at: nowIso,
            is_paused: false,
            paused_at: null,
            total_paused_sec: 0,
            session_msg_id: reusable.session_msg_id,
            live_expires_at: reusable.live_expires_at || null,
            is_active: true,
            updated_at: nowIso
          };
        }

        const { data: savedR, error: upErr } = await supabase
          .from("runners")
          .upsert(runnerPayload, { onConflict: "telegram_id" })
          .select()
          .maybeSingle();
        if (upErr) return res.status(500).json({ error: "Gagal memulai tracking.", detail: upErr.message });

        await supabase.from("track_points").delete().eq("telegram_id", uid);
        if (isContinue && Array.isArray(snap.track_points) && snap.track_points.length > 0) {
          const restoreRows = snap.track_points.slice(-400).map((pt) => ({
            telegram_id: uid,
            lat: Number(pt[0]),
            lng: Number(pt[1]),
            recorded_at: nowIso
          }));
          restoreRows.push({ telegram_id: uid, lat: startLat, lng: startLng, recorded_at: nowIso });
          await supabase.from("track_points").insert(restoreRows);
        } else {
          await supabase.from("track_points").insert({
            telegram_id: uid,
            lat: startLat,
            lng: startLng,
            recorded_at: nowIso
          });
        }

        await supabase.from("daily_logs").upsert(
          {
            run_date: getWibDateStr(),
            telegram_id: uid,
            chat_id: uid,
            name: runnerPayload.name,
            bib: runnerPayload.bib,
            community: runnerPayload.community,
            has_tracked: true,
            updated_at: nowIso
          },
          { onConflict: "run_date,telegram_id" }
        );

        await supabase.from("user_sessions").upsert(
          { telegram_id: uid, role: "runner", bot_state: "just_resumed", updated_at: nowIso },
          { onConflict: "telegram_id" }
        );

        const runnerForAlert = savedR || runnerPayload;
        await Promise.all([
          notifyVideographersRunnerStartedLive(supabase, runnerForAlert, baseUrl),
          checkAndNotifyRunnerNearVideographer(supabase, runnerForAlert, startLat, startLng, baseUrl),
          checkAndNotifyVideographersRunnerNear(supabase, runnerForAlert, startLat, startLng, baseUrl)
        ]).catch((e) => console.error("runner-self start alerts error:", e?.message || e));

        return res.status(200).json({ ok: true, activeRunner: savedR, continued: Boolean(isContinue) });
      }

      if (action === "stop") {
        const todayWib = getWibDateStr();
        const hasLiveRun = Boolean(activeRunner && activeRunner.lat != null && activeRunner.lng != null);
        let effEndMs = nowMs;
        let pts = [];

        if (hasLiveRun) {
          const { data: ptRows } = await supabase
            .from("track_points")
            .select("lat, lng, recorded_at")
            .eq("telegram_id", uid)
            .order("id", { ascending: true })
            .limit(500);
          pts = Array.isArray(ptRows) ? ptRows : [];
          if (!activeRunner.is_paused && pts.length > 0) {
            const lastPtMs = pts[pts.length - 1]?.recorded_at
              ? new Date(pts[pts.length - 1].recorded_at).getTime()
              : 0;
            if (Number.isFinite(lastPtMs) && lastPtMs > 0 && nowMs - lastPtMs > 25000) {
              effEndMs = lastPtMs;
            }
          }
        }

        const activeSec = hasLiveRun ? calcActiveElapsedSec(activeRunner, effEndMs) : 0;
        const totalDistM = Number(activeRunner?.total_distance_m || 0);
        const distKmNum = totalDistM / 1000;
        const finalPaceSec =
          distKmNum >= 0.05 && activeSec > 0
            ? activeSec / distKmNum
            : Number(activeRunner?.avg_pace_sec || 0);

        await supabase.from("track_points").delete().eq("telegram_id", uid);
        await supabase.from("runners").delete().eq("telegram_id", uid);

        const kmStr = distKmNum.toFixed(2);
        const timeStr = formatSecondsHMS(activeSec);
        const paceStr = formatPaceStr(finalPaceSec);

        if (isGuest) {
          return res.status(200).json({
            ok: true,
            stopped: true,
            is_guest: true,
            km: kmStr,
            time: timeStr,
            pace: paceStr
          });
        }

        if (hasLiveRun) {
          const preservedMeta = preserveRunnerSnapMeta(profile?.last_run_snapshot);
          const snapshot = {
            ...preservedMeta,
            total_distance_m: totalDistM,
            elapsed_sec: activeSec,
            avg_pace_sec: finalPaceSec,
            last_lat: activeRunner.lat,
            last_lng: activeRunner.lng,
            track_points: pts.map((p) => [p.lat, p.lng]),
            session_msg_id: Number(activeRunner.session_msg_id) > 0 ? activeRunner.session_msg_id : null,
            live_expires_at: activeRunner.live_expires_at || null,
            last_live_at: activeRunner.updated_at || nowIso,
            saved_at: nowIso,
            run_date: todayWib
          };

          await supabase.from("runner_profiles").upsert(
            {
              telegram_id: uid,
              name: activeRunner.name || profile?.name || "Runner",
              bib: activeRunner.bib || profile?.bib || "",
              category: activeRunner.category || profile?.category || "",
              community: activeRunner.community || profile?.community || "",
              gender: activeRunner.gender || profile?.gender || "",
              outfit_desc: activeRunner.outfit_desc || profile?.outfit_desc || "",
              outfit_photo_id: activeRunner.outfit_photo_id || profile?.outfit_photo_id || "",
              profile_completed: true,
              last_run_snapshot: snapshot,
              updated_at: nowIso
            },
            { onConflict: "telegram_id" }
          );

          await supabase.from("daily_logs").upsert(
            {
              run_date: todayWib,
              telegram_id: uid,
              chat_id: uid,
              name: activeRunner.name || "",
              bib: activeRunner.bib || "",
              community: activeRunner.community || "",
              has_tracked: true,
              vg_marked_met: Boolean(activeRunner.is_met),
              updated_at: nowIso
            },
            { onConflict: "run_date,telegram_id" }
          );
        }

        const bibParam = (activeRunner?.bib || profile?.bib)
          ? `&bib=${encodeURIComponent(activeRunner?.bib || profile?.bib)}`
          : "";
        const searchBibUrl = `${baseUrl}/?open=bib&uid=${uid}${bibParam}`;
        const socialLinks = await getSocialLinks(supabase);

        const kb = [];
        if (hasLiveRun) {
          kb.push([{ text: "📂 Koreksi Overlay (GPX / FIT)", callback_data: "correct_overlay_gpx" }]);
        }
        kb.push([{ text: "🔍 Search by BIB (Web)", url: searchBibUrl }]);
        if (hasLiveRun) {
          kb.push([
            { text: "▶️ Lanjutkan Lari", callback_data: "runner_continue_last" },
            { text: "🔄 Ulang Tracking", callback_data: "runner_restart_fresh" }
          ]);
        }
        kb.push([
          { text: "✅ Ya, Ketemu Videografer", callback_data: "confirm_met_yes" },
          { text: "❌ Tidak", callback_data: "confirm_met_no" }
        ]);
        kb.push(...buildTelegramSocialRows(socialLinks));

        await sendTgHtmlMessage(
          uid,
          [
            "<b>🏁 Tracking Dihentikan dari Web — Terima Kasih!</b>",
            "",
            ...(hasLiveRun
              ? [
                  `📏 Jarak tercatat: <b>${kmStr} km</b>`,
                  `⏱️ Time: <b>${timeStr}</b>`,
                  `⚡ Average Pace: <b>${paceStr}</b>`,
                  ""
                ]
              : []),
            "Data lokasi kamu di website tracking sudah <b>otomatis dihapus</b> demi privasi.",
            "",
            "<b>🎥 Apakah kamu tadi sempat bertemu dengan videografer di rute?</b>"
          ].join("\n"),
          { inline_keyboard: kb }
        );

        if (hasLiveRun) {
          await sendOverlayPngToTelegram(
            uid,
            { ...activeRunner, avg_pace_sec: finalPaceSec },
            effEndMs
          );
        }

        return res.status(200).json({
          ok: true,
          stopped: true,
          is_guest: false,
          km: kmStr,
          time: timeStr,
          pace: paceStr
        });
      }

      return res.status(400).json({ error: `Aksi runner-self '${action}' tidak dikenal.` });
    }

    // =========================================================================
    // ROUTE KHUSUS VIDEOGRAPHER (WAJIB TOKEN VALID)
    // =========================================================================
    const body = req.method === "GET" ? {} : parseJsonBody(req);
    const token =
      req.method === "GET"
        ? String(req.query?.token || "").trim()
        : String(body?.token || "").trim();

    const authRow = await verifyVgToken(supabase, token);
    if (!authRow) {
      return res.status(401).json({ error: "Sesi videografer tidak valid. Silakan login ulang." });
    }
    const vgId = authRow.telegram_id;

    // 6. VG STANDBY ON/OFF
    if (route === "vg-standby") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const isStandby = Boolean(body?.is_standby);
      const nowIso = new Date().toISOString();
      const { data: updated, error } = await supabase
        .from("videographers")
        .update({
          is_standby: isStandby,
          standby_updated_at: nowIso,
          updated_at: nowIso
        })
        .eq("telegram_id", vgId)
        .select()
        .maybeSingle();

      if (error) return res.status(500).json({ error: "Gagal mengubah status standby.", detail: error.message });
      return res.status(200).json({ ok: true, videographer: updated });
    }

    // 7. MARK RUNNER MET
    if (route === "mark-met") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const telegramId = Number(body?.telegram_id);
      const isMet = Boolean(body?.is_met);
      if (!telegramId || !Number.isFinite(telegramId)) {
        return res.status(400).json({ error: "telegram_id tidak valid." });
      }

      const { data, error } = await supabase
        .from("runners")
        .update({
          is_met: isMet,
          met_at: isMet ? new Date().toISOString() : null
        })
        .eq("telegram_id", telegramId)
        .select()
        .maybeSingle();

      if (error) return res.status(500).json({ error: "Gagal menyimpan status bertemu.", detail: error.message });
      if (!data) return res.status(404).json({ error: "Data pelari sudah tidak ada." });

      const todayWib = getWibDateStr();
      await supabase
        .from("daily_logs")
        .update({ vg_marked_met: isMet, updated_at: new Date().toISOString() })
        .eq("run_date", todayWib)
        .eq("telegram_id", telegramId);

      return res.status(200).json({ ok: true, runner: data });
    }

    // 8. VG SPOTS (CREATE / UPDATE / DELETE)
    if (route === "vg-spots") {
      const action = req.method === "DELETE" ? "delete" : req.method === "PUT" ? "update" : body?.action || "create";

      if (action === "delete") {
        const spotId = Number(body?.spot_id);
        if (!spotId || !Number.isFinite(spotId)) return res.status(400).json({ error: "ID titik stay tidak valid." });
        const { data: deleted, error: delErr } = await supabase
          .from("videographer_spots")
          .delete()
          .eq("id", spotId)
          .eq("telegram_id", vgId)
          .select()
          .maybeSingle();
        if (delErr) return res.status(500).json({ error: "Gagal menghapus titik stay.", detail: delErr.message });
        if (!deleted) return res.status(404).json({ error: "Titik stay tidak ditemukan." });
        return res.status(200).json({ ok: true, deleted_id: deleted.id });
      }

      if (action === "update") {
        const spotId = Number(body?.spot_id);
        if (!spotId || !Number.isFinite(spotId)) return res.status(400).json({ error: "ID titik stay tidak valid." });
        const { data: existingSpot, error: fetchErr } = await supabase
          .from("videographer_spots")
          .select("*")
          .eq("id", spotId)
          .eq("telegram_id", vgId)
          .maybeSingle();
        if (fetchErr || !existingSpot) return res.status(404).json({ error: "Titik stay tidak ditemukan." });

        let lat = body?.lat !== undefined && body?.lat !== null && body?.lat !== "" ? Number(body.lat) : existingSpot.lat;
        let lng = body?.lng !== undefined && body?.lng !== null && body?.lng !== "" ? Number(body.lng) : existingSpot.lng;
        const gmapsInput = typeof body?.gmaps_input === "string" ? body.gmaps_input.trim() : "";
        let autoLabel = "";

        if (gmapsInput) {
          const resolved = await resolveCoordsAndLabel(gmapsInput);
          if (!resolved) return res.status(400).json({ error: "Link Google Maps atau koordinat tidak terbaca." });
          lat = resolved.lat;
          lng = resolved.lng;
          autoLabel = resolved.label || "";
        }

        if (!isValidLatLng(lat, lng)) return res.status(400).json({ error: "Koordinat titik stay tidak valid." });
        const finalLabel = buildSpotLabel(body?.km, body?.place_name, autoLabel, existingSpot.label);

        const { data: updated, error: updErr } = await supabase
          .from("videographer_spots")
          .update({ label: finalLabel, lat, lng })
          .eq("id", spotId)
          .eq("telegram_id", vgId)
          .select()
          .maybeSingle();
        if (updErr) return res.status(500).json({ error: "Gagal memperbarui titik stay.", detail: updErr.message });
        return res.status(200).json({ ok: true, spot: updated });
      }

      // Create
      let lat = body?.lat !== undefined && body?.lat !== null && body?.lat !== "" ? Number(body.lat) : NaN;
      let lng = body?.lng !== undefined && body?.lng !== null && body?.lng !== "" ? Number(body.lng) : NaN;
      const gmapsInput = typeof body?.gmaps_input === "string" ? body.gmaps_input.trim() : "";
      let autoLabel = "";

      if (gmapsInput && !isValidLatLng(lat, lng)) {
        const resolved = await resolveCoordsAndLabel(gmapsInput);
        if (!resolved) return res.status(400).json({ error: "Link Google Maps atau koordinat tidak terbaca." });
        lat = resolved.lat;
        lng = resolved.lng;
        autoLabel = resolved.label || "";
      }

      if (!isValidLatLng(lat, lng)) {
        return res.status(400).json({ error: "Lokasi pin belum dipilih." });
      }

      const { data: existingSpots } = await supabase
        .from("videographer_spots")
        .select("id")
        .eq("telegram_id", vgId);
      const nextNum = (existingSpots?.length || 0) + 1;
      const finalLabel = buildSpotLabel(body?.km, body?.place_name, autoLabel, `Titik Stay #${nextNum}`);

      const { data: inserted, error: insErr } = await supabase
        .from("videographer_spots")
        .insert({ telegram_id: vgId, label: finalLabel, lat, lng })
        .select()
        .maybeSingle();
      if (insErr) return res.status(500).json({ error: "Gagal menyimpan titik stay.", detail: insErr.message });

      await supabase
        .from("videographers")
        .update({ profile_completed: true, updated_at: new Date().toISOString() })
        .eq("telegram_id", vgId);

      return res.status(200).json({ ok: true, spot: inserted });
    }

    // 9. DELETE RUNNER FROM MAP (Simpan snapshot & kirim notifikasi Telegram ke pelari)
    if (route === "vg-runners") {
      const telegramId = Number(body?.telegram_id);
      if (!telegramId || !Number.isFinite(telegramId)) {
        return res.status(400).json({ error: "telegram_id pelari tidak valid." });
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const [{ data: runnerRow }, { data: pts }] = await Promise.all([
        supabase.from("runners").select("*").eq("telegram_id", telegramId).maybeSingle(),
        supabase
          .from("track_points")
          .select("lat, lng, recorded_at")
          .eq("telegram_id", telegramId)
          .order("id", { ascending: true })
          .limit(500)
      ]);

      let savedSnapshot = null;
      if (!isGuestRunnerId(telegramId) && runnerRow && runnerRow.lat != null && runnerRow.lng != null) {
        let effEndMs = nowMs;
        if (!runnerRow.is_paused && Array.isArray(pts) && pts.length > 0) {
          const lastPtMs = pts[pts.length - 1]?.recorded_at
            ? new Date(pts[pts.length - 1].recorded_at).getTime()
            : 0;
          if (Number.isFinite(lastPtMs) && lastPtMs > 0 && nowMs - lastPtMs > 25000) {
            effEndMs = lastPtMs;
          }
        }

        const activeSec = calcActiveElapsedSec(runnerRow, effEndMs);
        const totalDistM = Number(runnerRow.total_distance_m || 0);
        const avgPaceSec =
          totalDistM >= 50 && activeSec > 0
            ? activeSec / (totalDistM / 1000)
            : Number(runnerRow.avg_pace_sec || 0);

        const { data: prevProfDel } = await supabase
          .from("runner_profiles")
          .select("last_run_snapshot")
          .eq("telegram_id", telegramId)
          .maybeSingle();
        const preservedMeta = preserveRunnerSnapMeta(prevProfDel?.last_run_snapshot);

        savedSnapshot = {
          ...preservedMeta,
          total_distance_m: totalDistM,
          elapsed_sec: activeSec,
          avg_pace_sec: avgPaceSec,
          last_lat: runnerRow.lat,
          last_lng: runnerRow.lng,
          track_points: (pts || []).map((p) => [p.lat, p.lng]),
          session_msg_id: Number(runnerRow.session_msg_id) > 0 ? runnerRow.session_msg_id : null,
          live_expires_at: runnerRow.live_expires_at || null,
          last_live_at: runnerRow.updated_at || nowIso,
          saved_at: nowIso,
          run_date: getWibDateStr(),
          deleted_by_vg: true
        };

        await supabase.from("runner_profiles").upsert(
          {
            telegram_id: telegramId,
            name: runnerRow.name || "Runner",
            bib: runnerRow.bib || "",
            category: runnerRow.category || "",
            community: runnerRow.community || "",
            gender: runnerRow.gender || "",
            outfit_desc: runnerRow.outfit_desc || "",
            outfit_photo_id: runnerRow.outfit_photo_id || "",
            profile_completed: true,
            last_run_snapshot: savedSnapshot,
            updated_at: nowIso
          },
          { onConflict: "telegram_id" }
        );
      }

      await supabase.from("track_points").delete().eq("telegram_id", telegramId);
      const { data: deleted, error } = await supabase
        .from("runners")
        .delete()
        .eq("telegram_id", telegramId)
        .select()
        .maybeSingle();
      if (error) return res.status(500).json({ error: "Gagal menghapus pelari.", detail: error.message });

      if (runnerRow || deleted) {
        await notifyRunnerDeletedByVg(telegramId, runnerRow || deleted, savedSnapshot);
      }

      return res.status(200).json({
        ok: true,
        deleted_id: deleted?.telegram_id || telegramId,
        notified: Boolean(runnerRow || deleted)
      });
    }

    // 10. EDIT VG PROFILE / OUTFIT / PHOTO
    if (route === "vg-profile") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const patch = {
        profile_completed: true,
        updated_at: new Date().toISOString()
      };
      if (typeof body?.name === "string" && body.name.trim()) {
        patch.name = body.name.trim().slice(0, 50);
      }
      if (typeof body?.outfit_desc === "string") {
        patch.outfit_desc = body.outfit_desc.trim().slice(0, 300);
      }
      if (typeof body?.photo_data_url === "string" && body.photo_data_url.startsWith("data:image/")) {
        const fileId = await uploadPhotoViaTelegram(vgId, body.photo_data_url);
        if (fileId) patch.outfit_photo_id = fileId;
      }

      const { data: updated, error } = await supabase
        .from("videographers")
        .update(patch)
        .eq("telegram_id", vgId)
        .select()
        .maybeSingle();
      if (error) return res.status(500).json({ error: "Gagal menyimpan profil.", detail: error.message });
      return res.status(200).json({ ok: true, videographer: updated });
    }

    // 11. VG ROUTES GPX / FIT (UPLOAD / TOGGLE / DELETE)
    if (route === "vg-routes") {
      const action = req.method === "DELETE" ? "delete" : body?.action || "upload";

      if (action === "delete") {
        const routeId = Number(body?.route_id);
        if (!routeId || !Number.isFinite(routeId)) return res.status(400).json({ error: "ID rute tidak valid." });
        const { error: delErr } = await supabase.from("event_routes").delete().eq("id", routeId);
        if (delErr) return res.status(500).json({ error: "Gagal menghapus rute.", detail: delErr.message });
        return res.status(200).json({ ok: true, deleted_id: routeId });
      }

      if (action === "toggle") {
        const routeId = Number(body?.route_id);
        const isActive = Boolean(body?.is_active);
        if (!routeId || !Number.isFinite(routeId)) return res.status(400).json({ error: "ID rute tidak valid." });
        const { data: updated, error: updErr } = await supabase
          .from("event_routes")
          .update({ is_active: isActive })
          .eq("id", routeId)
          .select()
          .maybeSingle();
        if (updErr) return res.status(500).json({ error: "Gagal mengubah status rute.", detail: updErr.message });
        return res.status(200).json({ ok: true, route: updated });
      }

      // Upload
      const filename = String(body?.filename || "route.gpx").trim();
      const customName = String(body?.custom_name || "").trim().slice(0, 64);
      const fileBase64 = typeof body?.file_base64 === "string" ? body.file_base64.trim() : "";
      if (!fileBase64) return res.status(400).json({ error: "Pilih file .GPX atau .FIT terlebih dahulu." });

      const cleanB64 = fileBase64.includes(",") ? fileBase64.split(",").pop() : fileBase64;
      const buffer = Buffer.from(cleanB64, "base64");
      if (buffer.length === 0 || buffer.length > 4.2 * 1024 * 1024) {
        return res.status(400).json({
          error: "Ukuran file terlalu besar untuk upload via web (maks 4 MB). Kirim langsung lewat Bot Telegram untuk file lebih besar."
        });
      }

      const parsed = await parseActivityFile(buffer, filename);
      if (!parsed.points || parsed.points.length < 2) {
        return res.status(400).json({ error: "File tidak berisi jalur koordinat GPS." });
      }

      const routeName = customName || parsed.name || "Rute Lari";
      const { data: inserted, error: insErr } = await supabase
        .from("event_routes")
        .insert({
          telegram_id: vgId,
          name: routeName,
          distance_m: parsed.totalDistanceM || 0,
          points: parsed.points,
          km_markers: parsed.kmMarkers || [],
          is_active: true
        })
        .select()
        .maybeSingle();
      if (insErr) return res.status(500).json({ error: "Gagal menyimpan rute.", detail: insErr.message });
      return res.status(200).json({ ok: true, route: inserted });
    }

    // 12. VG COMMUNITY REPORTS (LIST / KICK / DISMISS)
    if (route === "vg-community") {
      const action = req.method === "GET" ? "list" : String(body?.action || "list");

      if (action === "list") {
        const { data: reports, error } = await supabase
          .from("community_reports")
          .select("*")
          .eq("status", "pending")
          .order("created_at", { ascending: false })
          .limit(50);
        if (error) return res.status(500).json({ error: "Gagal memuat laporan komunitas.", detail: error.message });
        return res.status(200).json({ ok: true, reports: reports || [] });
      }

      if (action === "kick") {
        const telegramId = Number(body?.telegram_id);
        const reportId = body?.report_id ? Number(body.report_id) : null;
        if (!telegramId || !Number.isFinite(telegramId)) return res.status(400).json({ error: "ID pelari tidak valid." });

        const [{ data: existingRunner }, { data: existingProfile }] = await Promise.all([
          supabase.from("runners").select("community").eq("telegram_id", telegramId).maybeSingle(),
          supabase.from("runner_profiles").select("community").eq("telegram_id", telegramId).maybeSingle()
        ]);

        const oldComm = existingRunner?.community || existingProfile?.community || "";
        const nowIso = new Date().toISOString();

        await Promise.all([
          supabase.from("runners").update({ community: "" }).eq("telegram_id", telegramId),
          supabase.from("runner_profiles").update({ community: "", updated_at: nowIso }).eq("telegram_id", telegramId),
          supabase
            .from("community_reports")
            .update({ status: "removed", resolved_at: nowIso })
            .eq("reported_telegram_id", telegramId)
            .eq("status", "pending")
        ]);

        if (reportId) {
          await supabase
            .from("community_reports")
            .update({ status: "removed", resolved_at: nowIso })
            .eq("id", reportId);
        }

        if (oldComm) await notifyRunnerCommunityRemoved(telegramId, oldComm);
        return res.status(200).json({ ok: true, telegram_id: telegramId, removed_community: oldComm });
      }

      if (action === "dismiss") {
        const reportId = Number(body?.report_id);
        if (!reportId || !Number.isFinite(reportId)) return res.status(400).json({ error: "ID laporan tidak valid." });
        await supabase
          .from("community_reports")
          .update({ status: "dismissed", resolved_at: new Date().toISOString() })
          .eq("id", reportId);
        return res.status(200).json({ ok: true, dismissed_id: reportId });
      }

      return res.status(400).json({ error: "Aksi tidak dikenal." });
    }

    // 13. VG DAILY GOOGLE FOTO LINKS (CREATE / DELETE dari Website)
    if (route === "vg-daily-links") {
      if (req.method !== "POST" && req.method !== "DELETE") {
        return res.status(405).json({ error: "Method not allowed" });
      }
      const action = req.method === "DELETE" ? "delete" : String(body?.action || "create");

      if (action === "delete") {
        const linkId = Number(body?.link_id);
        if (!linkId || !Number.isFinite(linkId)) return res.status(400).json({ error: "ID link tidak valid." });
        const { data: targetRow } = await supabase
          .from("preview_links")
          .select("id, url")
          .eq("id", linkId)
          .maybeSingle();

        // Hapus sekaligus baris duplikat lama yang punya URL sama persis agar langsung bersih
        if (targetRow?.url) {
          const targetKey = normalizeUrlKey(targetRow.url);
          const { data: allRows } = await supabase.from("preview_links").select("id, url").limit(200);
          const dupIds = (allRows || [])
            .filter((r) => normalizeUrlKey(r.url) === targetKey)
            .map((r) => r.id);
          if (dupIds.length > 0) {
            await supabase.from("preview_links").delete().in("id", dupIds);
            return res.status(200).json({ ok: true, deleted_id: linkId, deleted_count: dupIds.length });
          }
        }

        const { error: delErr } = await supabase.from("preview_links").delete().eq("id", linkId);
        if (delErr) return res.status(500).json({ error: "Gagal menghapus link Google Foto.", detail: delErr.message });
        return res.status(200).json({ ok: true, deleted_id: linkId });
      }

      if (action === "update") {
        const linkId = Number(body?.link_id);
        if (!linkId || !Number.isFinite(linkId)) {
          return res.status(400).json({ error: "ID album Daily tidak valid." });
        }
        const url = String(body?.url || "").trim();
        const note = String(body?.note || "").trim().slice(0, 160);
        const runDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.run_date || ""))
          ? String(body.run_date)
          : getWibDateStr();

        if (!/^https?:\/\/\S+/i.test(url)) {
          return res.status(400).json({ error: "URL Google Foto tidak valid (harus diawali https://)." });
        }

        const { data: updated, error: updErr } = await supabase
          .from("preview_links")
          .update({
            run_date: runDate,
            videographer_id: vgId,
            url,
            note
          })
          .eq("id", linkId)
          .select()
          .maybeSingle();

        if (updErr) {
          return res.status(500).json({ error: "Gagal memperbarui album Daily.", detail: updErr.message });
        }
        return res.status(200).json({ ok: true, link: updated });
      }

      const url = String(body?.url || "").trim();
      const note = String(body?.note || "").trim().slice(0, 160);
      const runDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.run_date || ""))
        ? String(body.run_date)
        : getWibDateStr();

      if (!/^https?:\/\/\S+/i.test(url)) {
        return res.status(400).json({ error: "URL Google Foto tidak valid (harus diawali https://)." });
      }

      // Cek apakah link Google Foto yang sama sudah ada -> update agar tidak dobel
      const targetKey = normalizeUrlKey(url);
      const { data: recentLinks } = await supabase
        .from("preview_links")
        .select("id, url, note")
        .order("id", { ascending: false })
        .limit(100);
      const existingDup = (recentLinks || []).find((r) => normalizeUrlKey(r.url) === targetKey);

      if (existingDup) {
        const { data: updated, error: updErr } = await supabase
          .from("preview_links")
          .update({
            run_date: runDate,
            videographer_id: vgId,
            url,
            note: note || existingDup.note || ""
          })
          .eq("id", existingDup.id)
          .select()
          .maybeSingle();
        if (updErr) return res.status(500).json({ error: "Gagal memperbarui link Google Foto.", detail: updErr.message });
        return res.status(200).json({ ok: true, link: updated, updated_existing: true });
      }

      const { data: inserted, error: insErr } = await supabase
        .from("preview_links")
        .insert({
          run_date: runDate,
          videographer_id: vgId,
          url,
          note
        })
        .select()
        .maybeSingle();

      if (insErr) return res.status(500).json({ error: "Gagal menyimpan link Google Foto.", detail: insErr.message });
      return res.status(200).json({ ok: true, link: inserted });
    }

    // 14. VG BIB EVENTS MANAGER (MANUAL ADD CLIP / DELETE EVENT / DELETE CLIP)
    if (route === "vg-bib-events") {
      if (req.method !== "POST" && req.method !== "DELETE") {
        return res.status(405).json({ error: "Method not allowed" });
      }
      const action = req.method === "DELETE" ? "delete_event" : String(body?.action || "add_clip");

      if (action === "delete_event") {
        const eventId = Number(body?.event_id);
        if (!eventId || !Number.isFinite(eventId)) return res.status(400).json({ error: "ID event tidak valid." });
        const { error: delErr } = await supabase.from("bib_events").delete().eq("id", eventId);
        if (delErr) return res.status(500).json({ error: "Gagal menghapus event.", detail: delErr.message });
        return res.status(200).json({ ok: true, deleted_id: eventId });
      }

      if (action === "delete_clip") {
        const gdriveId = String(body?.gdrive_file_id || "").trim();
        const eventId = Number(body?.event_id);
        if (!gdriveId) return res.status(400).json({ error: "gdrive_file_id tidak valid." });
        let q = supabase.from("bib_videos").delete().eq("gdrive_file_id", gdriveId);
        if (eventId && Number.isFinite(eventId)) q = q.eq("event_id", eventId);
        const { error: delErr } = await q;
        if (delErr) return res.status(500).json({ error: "Gagal menghapus klip.", detail: delErr.message });
        return res.status(200).json({ ok: true, deleted_gdrive_id: gdriveId });
      }

      if (action === "update_event") {
        const eventId = Number(body?.event_id);
        if (!eventId || !Number.isFinite(eventId)) {
          return res.status(400).json({ error: "ID album/event tidak valid." });
        }

        const { data: existingEvRow } = await supabase
          .from("bib_events")
          .select("id, sync_summary")
          .eq("id", eventId)
          .maybeSingle();

        const patch = {
          updated_at: new Date().toISOString()
        };

        if (body?.gphoto_url !== undefined) {
          const gphotoUrl = String(body.gphoto_url || "").trim().slice(0, 300);
          if (gphotoUrl && !/^https?:\/\/\S+/i.test(gphotoUrl)) {
            return res.status(400).json({ error: "Link Google Foto harus diawali https:// (atau kosongkan untuk menghapus)." });
          }
          patch.gphoto_url = gphotoUrl;
        }

        if (typeof body?.event_name === "string" && body.event_name.trim()) {
          patch.event_name = body.event_name.trim().slice(0, 80);
        }

        if (/^\d{4}-\d{2}-\d{2}$/.test(String(body?.event_date || "").trim())) {
          const cleanDate = String(body.event_date).trim();
          patch.event_date = cleanDate;
          patch.event_month = cleanDate.slice(0, 7);
        }

        if (body?.gdrive_folder_url !== undefined || body?.gdrive_folder_id !== undefined) {
          const rawFolder = String(body?.gdrive_folder_url ?? body?.gdrive_folder_id ?? "").trim();
          if (!rawFolder) {
            patch.gdrive_folder_id = "";
            patch.gdrive_folder_url = "";
          } else {
            const fId = extractGdriveId(rawFolder);
            if (!fId) {
              return res.status(400).json({ error: "Link atau ID Folder Google Drive tidak valid." });
            }
            patch.gdrive_folder_id = fId;
            patch.gdrive_folder_url = `https://drive.google.com/drive/folders/${fId}`;
          }
        }

        if (body?.category === "daily" || body?.category === "event") {
          patch.category = body.category;
        }

        const hasSpotUpdate = body?.spot_name !== undefined || body?.custom_spot !== undefined;
        const cleanSpot = hasSpotUpdate
          ? String(body?.spot_name ?? body?.custom_spot ?? "").trim().slice(0, 100)
          : undefined;

        const hasHiResFolderUpdate =
          body?.hires_folder_url !== undefined ||
          body?.hires_folder_id !== undefined ||
          body?.hires_combined_folder_url !== undefined;
        let normalizedHiResUrl = "";
        if (hasHiResFolderUpdate) {
          const rawHr = String(
            body?.hires_folder_url ?? body?.hires_folder_id ?? body?.hires_combined_folder_url ?? ""
          ).trim();
          if (rawHr) {
            const hrId = extractGdriveId(rawHr);
            if (!hrId) {
              return res.status(400).json({ error: "Link atau ID Folder Google Drive Hi-Res tidak valid." });
            }
            normalizedHiResUrl = `https://drive.google.com/drive/folders/${hrId}`;
          }
        }

        if (hasSpotUpdate || hasHiResFolderUpdate) {
          const prevSummary =
            existingEvRow?.sync_summary && typeof existingEvRow.sync_summary === "object"
              ? existingEvRow.sync_summary
              : {};
          patch.sync_summary = {
            ...prevSummary,
            ...(hasSpotUpdate ? { custom_spot: cleanSpot } : {}),
            ...(hasHiResFolderUpdate
              ? {
                  hires_folder_url: normalizedHiResUrl,
                  hires_combined_folder_url: normalizedHiResUrl
                }
              : {})
          };
        }

        let { data: updatedEv, error: updErr } = await supabase
          .from("bib_events")
          .update(patch)
          .eq("id", eventId)
          .select()
          .maybeSingle();

        if (isMissingColumnError(updErr)) {
          delete patch.event_month;
          delete patch.category;
          delete patch.sync_summary;
          const fb = await supabase
            .from("bib_events")
            .update(patch)
            .eq("id", eventId)
            .select()
            .maybeSingle();
          updatedEv = fb.data;
          updErr = fb.error;
        }

        if (updErr) {
          return res.status(500).json({
            error: "Gagal menyimpan perubahan album/event.",
            detail: updErr.message
          });
        }

        if (hasSpotUpdate) {
          try {
            if (cleanSpot) {
              await supabase
                .from("bib_videos")
                .update({ spot_name: cleanSpot })
                .eq("event_id", eventId);
            } else {
              const { data: vidRows } = await supabase
                .from("bib_videos")
                .select("id, raw_meta, folder_path")
                .eq("event_id", eventId)
                .limit(5000);
              if (Array.isArray(vidRows) && vidRows.length > 0) {
                const groups = new Map();
                for (const vr of vidRows) {
                  const origSpot = String(vr?.raw_meta?.spot || vr?.folder_path || "").trim().slice(0, 100) || null;
                  const gKey = origSpot === null ? "__NULL__" : origSpot;
                  if (!groups.has(gKey)) groups.set(gKey, { val: origSpot, ids: [] });
                  groups.get(gKey).ids.push(vr.id);
                }
                for (const { val, ids } of groups.values()) {
                  for (let i = 0; i < ids.length; i += 200) {
                    await supabase
                      .from("bib_videos")
                      .update({ spot_name: val })
                      .in("id", ids.slice(i, i + 200));
                  }
                }
              }
            }
          } catch (spotSyncErr) {
            console.error("update_event spot sync warning:", spotSyncErr?.message);
          }
        }

        return res.status(200).json({
          ok: true,
          event: updatedEv
            ? {
                ...updatedEv,
                custom_spot: String(updatedEv?.sync_summary?.custom_spot || cleanSpot || "").trim()
              }
            : updatedEv
        });
      }

      // Manual add 1 Google Drive video clip (mendukung Daily tanpa BIB & Event, + auto baca header MP4 128 KB)
      const targetEventId = body?.event_id ? Number(body.event_id) : null;
      const categoryInput = String(body?.category || "event").trim().toLowerCase() === "daily" ? "daily" : "event";
      const eventName = String(body?.event_name || "").trim().slice(0, 80);
      const eventDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.event_date || "").trim())
        ? String(body.event_date).trim()
        : getWibDateStr();
      const eventMonth = eventDate.slice(0, 7);
      const gdriveInput = String(body?.gdrive_url || body?.gdrive_file_id || "").trim();
      const gdriveFileId = extractGdriveId(gdriveInput);
      const manualFileName = String(body?.file_name || "").trim().slice(0, 140);
      const manualSpot = String(body?.spot_name || "").trim().slice(0, 100);
      const manualCapturedTime = String(body?.captured_time || "").trim().slice(0, 16);
      const manualBibs = parseManualBibList(body?.bibs || "");

      if (!gdriveFileId) {
        return res.status(400).json({ error: "Link Google Drive atau File ID tidak valid." });
      }

      // 1. Cari album/event berdasarkan event_id dulu, lalu (event_name + event_date), atau buat baru
      let eventRow = null;
      if (targetEventId && Number.isFinite(targetEventId)) {
        const { data: byId } = await supabase
          .from("bib_events")
          .select("*")
          .eq("id", targetEventId)
          .maybeSingle();
        if (byId) eventRow = byId;
      }

      if (!eventRow) {
        if (!eventName) {
          return res.status(400).json({ error: "Pilih album/event yang ada atau isi Nama Album terlebih dahulu." });
        }
        const { data: existingEv } = await supabase
          .from("bib_events")
          .select("*")
          .ilike("event_name", eventName)
          .eq("event_date", eventDate)
          .limit(1)
          .maybeSingle();

        const gphotoUrlManual = String(body?.gphoto_url || "").trim().slice(0, 300);
        if (existingEv) {
          eventRow = existingEv;
          if (gphotoUrlManual && /^https?:\/\/\S+/i.test(gphotoUrlManual)) {
            const { data: updEv } = await supabase
              .from("bib_events")
              .update({ gphoto_url: gphotoUrlManual, updated_at: new Date().toISOString() })
              .eq("id", existingEv.id)
              .select()
              .maybeSingle();
            if (updEv) eventRow = updEv;
          }
        } else {
          const insertEvObj = {
            telegram_id: vgId,
            event_name: eventName,
            event_date: eventDate,
            category: categoryInput,
            event_month: eventMonth,
            is_active: true,
            updated_at: new Date().toISOString()
          };
          if (gphotoUrlManual && /^https?:\/\/\S+/i.test(gphotoUrlManual)) {
            insertEvObj.gphoto_url = gphotoUrlManual;
          }
          let { data: createdEv, error: evErr } = await supabase
            .from("bib_events")
            .insert(insertEvObj)
            .select()
            .maybeSingle();
          if (isMissingColumnError(evErr)) {
            delete insertEvObj.category;
            delete insertEvObj.event_month;
            if (categoryInput === "daily" && !/^(\[daily\]|daily\b)/i.test(insertEvObj.event_name)) {
              insertEvObj.event_name = `Daily ${insertEvObj.event_name}`.slice(0, 80);
            }
            const fb = await supabase.from("bib_events").insert(insertEvObj).select().maybeSingle();
            createdEv = fb.data;
            evErr = fb.error;
          }
          if (evErr) return res.status(500).json({ error: "Gagal membuat album/event.", detail: evErr.message });
          eventRow = createdEv;
        }
      }

      // 2. Opsional: coba baca metadata Drive + 128 KB MP4 header secara otomatis (graceful fallback ke input manual)
      let driveFileObj = {
        id: gdriveFileId,
        name: manualFileName || `${gdriveFileId.slice(0, 12)}.mp4`,
        size: 0,
        modifiedTime: null,
        createdTime: null,
        driveDurationSec: null,
        folderPath: manualSpot
      };
      let mp4Meta = null;
      let autoReadSuccess = false;

      if (body?.auto_read_meta !== false) {
        try {
          const auth = await resolveDriveAuth();
          const metaUrl = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(gdriveFileId)}`);
          metaUrl.searchParams.set("fields", "id,name,mimeType,size,modifiedTime,createdTime,videoMediaMetadata(durationMillis)");
          metaUrl.searchParams.set("supportsAllDrives", "true");
          const headers = {};
          if (auth.mode === "service_account" && auth.accessToken) {
            headers.Authorization = `Bearer ${auth.accessToken}`;
          } else if (auth.apiKey) {
            metaUrl.searchParams.set("key", auth.apiKey);
          }

          const metaRes = await fetch(metaUrl.toString(), { headers });
          if (metaRes.ok) {
            const fJson = await metaRes.json().catch(() => null);
            if (fJson?.id) {
              driveFileObj = {
                id: gdriveFileId,
                name: manualFileName || String(fJson.name || "").trim() || driveFileObj.name,
                size: Number(fJson.size) || 0,
                modifiedTime: fJson.modifiedTime || null,
                createdTime: fJson.createdTime || null,
                driveDurationSec: fJson.videoMediaMetadata?.durationMillis
                  ? Math.round((Number(fJson.videoMediaMetadata.durationMillis) / 1000) * 100) / 100
                  : null,
                folderPath: manualSpot
              };
            }
          }

          mp4Meta = await fetchAndParseDriveMp4Header(driveFileObj, auth);
          if (mp4Meta && (mp4Meta.has_moov || mp4Meta.lat != null || mp4Meta.orig || mp4Meta.bibs?.length > 0)) {
            autoReadSuccess = true;
          }
        } catch {
          // Abaikan error auto-scan: tetap lanjut menyimpan pakai input manual
        }
      }

      // Gabungkan hasil auto-scan + override manual dari form / spot default album videografer
      const albumCustomSpot = String(eventRow?.sync_summary?.custom_spot || "").trim().slice(0, 100);
      const mergedMp4Meta = {
        ...(mp4Meta || {}),
        orig: manualFileName || mp4Meta?.orig || driveFileObj.name,
        spot: manualSpot || albumCustomSpot || mp4Meta?.spot || "",
        bibs: Array.from(new Set([...(mp4Meta?.bibs || []), ...manualBibs]))
      };

      const built = buildIndexedVideoRows(eventRow.id, driveFileObj, mergedMp4Meta);
      let detectedFormManual = null;
      const rowsToUpsert = built.rows.map((r) => {
        const fObj = extractFormFromRow(r);
        if (fObj && !detectedFormManual) detectedFormManual = fObj;
        const nextRow = {
          ...r,
          captured_time: manualCapturedTime || r.captured_time || ""
        };
        if (fObj) {
          nextRow.form_json = fObj;
          nextRow.form_score = fObj.score;
          nextRow.form_grade = fObj.grade || null;
          nextRow.form_cadence_est = fObj.cadence_est;
          nextRow.form_sym = fObj.sym;
          nextRow.form_view = fObj.view || null;
        }
        return nextRow;
      });

      // Hapus baris lama untuk file_id ini di event ini sebelum upsert agar tidak tersisa baris kosong/BIB lama
      await supabase
        .from("bib_videos")
        .delete()
        .eq("event_id", eventRow.id)
        .eq("gdrive_file_id", gdriveFileId);

      let { error: upErr } = await supabase
        .from("bib_videos")
        .upsert(rowsToUpsert, { onConflict: "event_id,bib_code,gdrive_file_id" });

      if (isMissingColumnError(upErr)) {
        const legacyRows = rowsToUpsert.map((r) => ({
          event_id: r.event_id,
          bib_code: r.bib_code,
          bib_digits: r.bib_digits,
          all_bibs: r.all_bibs,
          file_name: r.file_name,
          gdrive_file_id: r.gdrive_file_id,
          captured_time: r.captured_time
        }));
        const fbUp = await supabase
          .from("bib_videos")
          .upsert(legacyRows, { onConflict: "event_id,bib_code,gdrive_file_id" });
        upErr = fbUp.error;
      }

      if (upErr) return res.status(500).json({ error: "Gagal menyimpan video manual.", detail: upErr.message });

      return res.status(200).json({
        ok: true,
        event: eventRow,
        file_name: driveFileObj.name,
        indexed_bibs: built.mergedBibs,
        has_gps: built.hasGps,
        has_form: Boolean(detectedFormManual),
        form: detectedFormManual,
        auto_read_meta: autoReadSuccess,
        gdrive_file_id: gdriveFileId
      });
    }

    // 14B. VG MANIFEST IMPORT (index_manifest.json / index_manifest.csv dari Wans Preview Studio)
    if (route === "vg-manifest-import") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

      const token = String(body?.token || "").trim();
      const vgAuth = await verifyVgToken(supabase, token);
      if (!vgAuth) return res.status(401).json({ error: "Sesi videografer tidak valid." });

      const targetEventId = body?.event_id ? Number(body.event_id) : null;
      const categoryInput = String(body?.category || "event").trim().toLowerCase() === "daily" ? "daily" : "event";
      const eventName = String(body?.event_name || "").trim().slice(0, 80);
      const eventDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.event_date || "").trim())
        ? String(body.event_date).trim()
        : getWibDateStr();
      const eventMonth = eventDate.slice(0, 7);
      const manifestRaw = body?.manifest ?? body?.manifest_text ?? body?.csv_text ?? body?.items ?? null;
      const parsedItems = parseIndexManifestPayload(manifestRaw);

      if (!Array.isArray(parsedItems) || parsedItems.length === 0) {
        return res.status(400).json({ error: "Manifest kosong atau format JSON/CSV tidak dikenali." });
      }

      let eventRow = null;
      if (targetEventId && Number.isFinite(targetEventId)) {
        const { data: byId } = await supabase.from("bib_events").select("*").eq("id", targetEventId).maybeSingle();
        if (byId) eventRow = byId;
      }
      if (!eventRow) {
        if (!eventName) {
          return res.status(400).json({ error: "Pilih album/event atau isi Nama Album terlebih dahulu." });
        }
        const { data: existingEv } = await supabase
          .from("bib_events")
          .select("*")
          .ilike("event_name", eventName)
          .eq("event_date", eventDate)
          .limit(1)
          .maybeSingle();
        if (existingEv) {
          eventRow = existingEv;
        } else {
          const { data: createdEv, error: evErr } = await supabase
            .from("bib_events")
            .insert({
              telegram_id: vgAuth.telegram_id,
              event_name: eventName,
              event_date: eventDate,
              category: categoryInput,
              event_month: eventMonth,
              is_active: true,
              updated_at: new Date().toISOString()
            })
            .select()
            .maybeSingle();
          if (evErr || !createdEv) {
            return res.status(500).json({ error: "Gagal membuat album baru.", detail: evErr?.message });
          }
          eventRow = createdEv;
        }
      }

      const { data: existingRows } = await supabase
        .from("bib_videos")
        .select("*")
        .eq("event_id", eventRow.id)
        .limit(5000);

      const byFileId = new Map();
      const byFileName = new Map();
      for (const r of existingRows || []) {
        if (r.gdrive_file_id) {
          const k = String(r.gdrive_file_id);
          if (!byFileId.has(k)) byFileId.set(k, []);
          byFileId.get(k).push(r);
        }
        const fnCandidates = [r.file_name, r.orig_name]
          .map((s) => String(s || "").trim().toLowerCase())
          .filter(Boolean);
        for (const fn of new Set(fnCandidates)) {
          if (!byFileName.has(fn)) byFileName.set(fn, []);
          byFileName.get(fn).push(r);
          const stem = fn.replace(/\.[^.]+$/, "");
          if (stem && stem !== fn) {
            if (!byFileName.has(stem)) byFileName.set(stem, []);
            byFileName.get(stem).push(r);
          }
        }
      }

      let matchedCount = 0;
      let formSavedCount = 0;
      const upsertRows = [];

      for (const item of parsedItems) {
        const formObj = normalizeRunningFormObj(item?.form);
        if (!formObj) continue;

        const fid = String(item?.gdrive_file_id || "").trim();
        const fnKeys = [item?.file_name, item?.orig_name, item?.orig]
          .map((s) => String(s || "").trim().toLowerCase())
          .filter(Boolean);
        let targets = (fid && byFileId.get(fid)) || [];
        if (targets.length === 0) {
          for (const k of fnKeys) {
            const hit = byFileName.get(k) || byFileName.get(k.replace(/\.[^.]+$/, ""));
            if (hit && hit.length > 0) {
              targets = hit;
              break;
            }
          }
        }

        if (targets.length === 0) continue;
        matchedCount += 1;

        for (const tr of targets) {
          const nextRawMeta = {
            ...(tr.raw_meta && typeof tr.raw_meta === "object" ? tr.raw_meta : {}),
            form: formObj
          };
          upsertRows.push({
            id: tr.id,
            event_id: tr.event_id,
            bib_code: tr.bib_code,
            bib_digits: tr.bib_digits,
            all_bibs: tr.all_bibs,
            bibs: tr.bibs,
            file_name: tr.file_name,
            orig_name: tr.orig_name,
            spot_name: item.spot_name || tr.spot_name,
            folder_path: tr.folder_path,
            gdrive_file_id: tr.gdrive_file_id,
            captured_time: item.captured_time || tr.captured_time,
            recorded_at: item.recorded_at || tr.recorded_at,
            duration_sec: item.duration_sec ?? tr.duration_sec,
            lat: item.lat ?? tr.lat,
            lon: item.lon ?? tr.lon,
            raw_meta: nextRawMeta,
            form_json: formObj,
            form_score: formObj.score,
            form_grade: formObj.grade || null,
            form_cadence_est: formObj.cadence_est,
            form_sym: formObj.sym,
            form_view: formObj.view || null
          });
          formSavedCount += 1;
        }
      }

      if (upsertRows.length > 0) {
        for (let i = 0; i < upsertRows.length; i += 150) {
          const chunk = upsertRows.slice(i, i + 150);
          let { error: upErr } = await supabase
            .from("bib_videos")
            .upsert(chunk, { onConflict: "event_id,bib_code,gdrive_file_id" });
          if (isMissingColumnError(upErr)) {
            const metaOnlyChunk = chunk.map((r) => {
              const copy = { ...r };
              delete copy.form_json;
              delete copy.form_score;
              delete copy.form_grade;
              delete copy.form_cadence_est;
              delete copy.form_sym;
              delete copy.form_view;
              return copy;
            });
            const fb = await supabase
              .from("bib_videos")
              .upsert(metaOnlyChunk, { onConflict: "event_id,bib_code,gdrive_file_id" });
            upErr = fb.error;
          }
          if (upErr) {
            return res.status(500).json({ error: "Gagal menyimpan data Running Form AI.", detail: upErr.message });
          }
        }
      }

      return res.status(200).json({
        ok: true,
        event_id: eventRow.id,
        parsed_total: parsedItems.length,
        matched_videos: matchedCount,
        rows_updated: formSavedCount
      });
    }

    // 15. VG BIB BATCH SYNC (Dipanggil oleh Google Apps Script untuk 1-Klik Sync Folder Google Drive)
    if (route === "vg-bib-sync") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

      const eventName = String(body?.event_name || "").trim().slice(0, 80);
      const eventDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.event_date || ""))
        ? String(body.event_date)
        : getWibDateStr();
      const folderId = extractGdriveId(body?.gdrive_folder_id || body?.gdrive_folder_url || "");
      const folderUrl = folderId
        ? `https://drive.google.com/drive/folders/${folderId}`
        : String(body?.gdrive_folder_url || "").trim().slice(0, 240);
      const note = String(body?.note || "").trim().slice(0, 200);
      const gphotoUrlSync = String(body?.gphoto_url || "").trim().slice(0, 300);
      const validGphotoSync = /^https?:\/\/\S+/i.test(gphotoUrlSync) ? gphotoUrlSync : "";
      const replaceExisting = Boolean(body?.replace_existing);
      const files = Array.isArray(body?.files) ? body.files : [];

      if (!eventName) {
        return res.status(400).json({ error: "event_name wajib diisi." });
      }

      // Cari event berdasarkan gdrive_folder_id dulu, lalu (event_name + event_date)
      let eventRow = null;
      if (folderId) {
        const { data: byFolder } = await supabase
          .from("bib_events")
          .select("*")
          .eq("gdrive_folder_id", folderId)
          .limit(1)
          .maybeSingle();
        if (byFolder) eventRow = byFolder;
      }
      if (!eventRow) {
        const { data: byName } = await supabase
          .from("bib_events")
          .select("*")
          .ilike("event_name", eventName)
          .eq("event_date", eventDate)
          .limit(1)
          .maybeSingle();
        if (byName) eventRow = byName;
      }

      const nowIso = new Date().toISOString();
      if (eventRow) {
        const updPayload = {
          event_name: eventName,
          event_date: eventDate,
          gdrive_folder_id: folderId || eventRow.gdrive_folder_id,
          gdrive_folder_url: folderUrl || eventRow.gdrive_folder_url,
          note: note || eventRow.note,
          is_active: true,
          updated_at: nowIso
        };
        if (validGphotoSync) updPayload.gphoto_url = validGphotoSync;
        const { data: updEv } = await supabase
          .from("bib_events")
          .update(updPayload)
          .eq("id", eventRow.id)
          .select()
          .maybeSingle();
        if (updEv) eventRow = updEv;
      } else {
        const insPayload = {
          telegram_id: vgId,
          event_name: eventName,
          event_date: eventDate,
          gdrive_folder_id: folderId,
          gdrive_folder_url: folderUrl,
          note,
          is_active: true,
          updated_at: nowIso
        };
        if (validGphotoSync) insPayload.gphoto_url = validGphotoSync;
        const { data: newEv, error: evErr } = await supabase
          .from("bib_events")
          .insert(insPayload)
          .select()
          .maybeSingle();
        if (evErr) return res.status(500).json({ error: "Gagal membuat event BIB.", detail: evErr.message });
        eventRow = newEv;
      }

      if (replaceExisting) {
        await supabase.from("bib_videos").delete().eq("event_id", eventRow.id);
      }

      const upsertRows = [];
      let skippedFiles = 0;
      let syncedFileCount = 0;

      for (const item of files) {
        const fileId = extractGdriveId(item?.file_id || item?.gdrive_file_id || item?.url || "");
        const fileName = String(item?.file_name || item?.name || "").trim().slice(0, 140);
        if (!fileId || !fileName) {
          skippedFiles += 1;
          continue;
        }

        const providedBibs = Array.isArray(item?.bibs)
          ? item.bibs.map((b) => normalizeBibCode(b)).filter((b) => b.length >= 2)
          : [];
        const bibs = providedBibs.length > 0 ? Array.from(new Set(providedBibs)) : extractBibsFromFilename(fileName);

        if (bibs.length === 0) {
          skippedFiles += 1;
          continue;
        }

        syncedFileCount += 1;
        const allBibsStr = bibs.join(", ");
        const capturedTime = String(item?.captured_time || "").trim() || extractTimeFromFilename(fileName);

        for (const code of bibs) {
          upsertRows.push({
            event_id: eventRow.id,
            bib_code: code,
            bib_digits: extractBibDigits(code),
            all_bibs: allBibsStr,
            file_name: fileName,
            gdrive_file_id: fileId,
            captured_time: capturedTime
          });
        }
      }

      if (upsertRows.length > 0) {
        // Chunk upsert per 200 baris agar selalu stabil
        for (let i = 0; i < upsertRows.length; i += 200) {
          const chunk = upsertRows.slice(i, i + 200);
          const { error: upErr } = await supabase
            .from("bib_videos")
            .upsert(chunk, { onConflict: "event_id,bib_code,gdrive_file_id" });
          if (upErr) {
            return res.status(500).json({ error: "Gagal menyimpan batch video BIB.", detail: upErr.message });
          }
        }
      }

      let socialSynced = false;
      if (body?.social_links && typeof body.social_links === "object") {
        try {
          await saveSocialLinks(supabase, body.social_links);
          socialSynced = true;
        } catch (sErr) {
          console.error("Optional social sync inside vg-bib-sync skipped:", sErr?.message);
        }
      }

      return res.status(200).json({
        ok: true,
        event_id: eventRow.id,
        event_name: eventRow.event_name,
        synced_files: syncedFileCount,
        indexed_bib_rows: upsertRows.length,
        skipped_no_bib: skippedFiles,
        social_synced: socialSynced
      });
    }

    // 15B. VG 1-KLIK SYNC GOOGLE DRIVE (HEADER MP4 128 KB — POLA 2, TANPA GOOGLE APPS SCRIPT)
    if (route === "vg-gdrive-sync") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

      const eventIdInput = body?.event_id ? Number(body.event_id) : null;
      const categoryInput = String(body?.category || "event").trim().toLowerCase() === "daily" ? "daily" : "event";
      const hasExplicitDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.event_date || "").trim());
      const rawMonthInput = String(body?.event_month || "").trim();
      const eventDateInput = hasExplicitDate
        ? String(body.event_date).trim()
        : /^\d{4}-\d{2}$/.test(rawMonthInput)
          ? `${rawMonthInput}-01`
          : getWibDateStr();
      const eventMonthInput = hasExplicitDate
        ? eventDateInput.slice(0, 7)
        : /^\d{4}-\d{2}$/.test(rawMonthInput)
          ? rawMonthInput
          : eventDateInput.slice(0, 7);
      const eventNameInput = String(body?.event_name || "").trim().slice(0, 80);
      const folderIdInput = extractGdriveId(body?.gdrive_folder_id || body?.gdrive_folder_url || "");
      const gphotoUrlInput = String(body?.gphoto_url || "").trim().slice(0, 300);
      const validGphoto = /^https?:\/\/\S+/i.test(gphotoUrlInput) ? gphotoUrlInput : "";
      const hasSpotInput = body?.spot_name !== undefined || body?.custom_spot !== undefined;
      const spotInputClean = hasSpotInput
        ? String(body?.spot_name ?? body?.custom_spot ?? "").trim().slice(0, 100)
        : "";
      const forceRescan = Boolean(body?.force_rescan);
      const offset = Math.max(0, Number(body?.offset || 0));
      const batchSize = Math.max(5, Math.min(25, Number(body?.batch_size || 18)));

      // 1. Cari atau buat baris bib_events
      let eventRow = null;
      if (eventIdInput && Number.isFinite(eventIdInput)) {
        const { data: byId } = await supabase
          .from("bib_events")
          .select("*")
          .eq("id", eventIdInput)
          .maybeSingle();
        if (byId) eventRow = byId;
      }

      const folderId = folderIdInput || extractGdriveId(eventRow?.gdrive_folder_id || eventRow?.gdrive_folder_url || "");
      if (!folderId) {
        return res.status(400).json({ error: "Link atau ID Folder Google Drive wajib diisi." });
      }

      if (!eventRow) {
        const { data: byFolder } = await supabase
          .from("bib_events")
          .select("*")
          .eq("gdrive_folder_id", folderId)
          .limit(1)
          .maybeSingle();
        if (byFolder) eventRow = byFolder;
      }

      if (!eventRow && eventNameInput) {
        const { data: byName } = await supabase
          .from("bib_events")
          .select("*")
          .ilike("event_name", eventNameInput)
          .eq("event_date", eventDateInput)
          .limit(1)
          .maybeSingle();
        if (byName) eventRow = byName;
      }

      const formatShortIndoDate = (ymd) => {
        const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!m) return ymd || "";
        const mon = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
        return `${Number(m[3])} ${mon[Math.max(0, Math.min(11, Number(m[2]) - 1))]} ${m[1]}`;
      };
      const defaultTitle =
        categoryInput === "daily"
          ? hasExplicitDate
            ? `Daily ${formatShortIndoDate(eventDateInput)}`
            : `Daily ${formatIndoMonthLabel(eventMonthInput)}`
          : `Event ${eventDateInput}`;
      const finalEventName = eventNameInput || eventRow?.event_name || defaultTitle;
      const folderUrl = `https://drive.google.com/drive/folders/${folderId}`;
      const nowIso = new Date().toISOString();

      const existingCustomSpot = String(eventRow?.sync_summary?.custom_spot || "").trim().slice(0, 100);
      const effectiveCustomSpot = hasSpotInput ? spotInputClean : existingCustomSpot;

      if (eventRow) {
        const prevSyncSummary =
          eventRow?.sync_summary && typeof eventRow.sync_summary === "object"
            ? eventRow.sync_summary
            : {};
        const updEvPayload = {
          event_name: finalEventName,
          event_date: eventDateInput || eventRow.event_date,
          category: categoryInput,
          event_month: eventMonthInput,
          gdrive_folder_id: folderId,
          gdrive_folder_url: folderUrl,
          sync_summary: {
            ...prevSyncSummary,
            custom_spot: effectiveCustomSpot
          },
          is_active: true,
          updated_at: nowIso
        };
        if (validGphoto) updEvPayload.gphoto_url = validGphoto;
        let { data: updEv, error: updErr } = await supabase
          .from("bib_events")
          .update(updEvPayload)
          .eq("id", eventRow.id)
          .select()
          .maybeSingle();
        if (isMissingColumnError(updErr)) {
          delete updEvPayload.category;
          delete updEvPayload.event_month;
          if (categoryInput === "daily" && !/^(\[daily\]|daily\b)/i.test(updEvPayload.event_name)) {
            updEvPayload.event_name = `Daily ${updEvPayload.event_name}`.slice(0, 80);
          }
          const fb = await supabase.from("bib_events").update(updEvPayload).eq("id", eventRow.id).select().maybeSingle();
          updEv = fb.data;
        }
        if (updEv) eventRow = updEv;
      } else {
        const insEvPayload = {
          telegram_id: vgId,
          event_name: finalEventName,
          event_date: eventDateInput,
          category: categoryInput,
          event_month: eventMonthInput,
          gdrive_folder_id: folderId,
          gdrive_folder_url: folderUrl,
          ...(effectiveCustomSpot ? { sync_summary: { custom_spot: effectiveCustomSpot } } : {}),
          is_active: true,
          updated_at: nowIso
        };
        if (validGphoto) insEvPayload.gphoto_url = validGphoto;
        let { data: newEv, error: evErr } = await supabase
          .from("bib_events")
          .insert(insEvPayload)
          .select()
          .maybeSingle();
        if (isMissingColumnError(evErr)) {
          delete insEvPayload.category;
          delete insEvPayload.event_month;
          if (categoryInput === "daily" && !/^(\[daily\]|daily\b)/i.test(insEvPayload.event_name)) {
            insEvPayload.event_name = `Daily ${insEvPayload.event_name}`.slice(0, 80);
          }
          const fb = await supabase.from("bib_events").insert(insEvPayload).select().maybeSingle();
          newEv = fb.data;
          evErr = fb.error;
        }
        if (evErr) {
          return res.status(500).json({ error: "Gagal membuat folder event/daily.", detail: evErr.message });
        }
        eventRow = newEv;
      }

      // 2. Autentikasi Google Drive API v3 & ambil daftar video MP4 di folder (termasuk subfolder Spot)
      let auth;
      try {
        auth = await resolveDriveAuth();
      } catch (authErr) {
        return res.status(400).json({ error: authErr.message });
      }

      let allDriveVideos;
      try {
        allDriveVideos = await listDriveVideosRecursive(folderId, auth, 4);
      } catch (listErr) {
        return res.status(502).json({ error: listErr.message });
      }

      // Pisahkan video di subfolder Hi-Res / Slowmo agar tidak ikut ter-index sebagai kartu preview duplikat
      const driveFiles = [];
      const inlineHiResVideos = [];
      for (const f of allDriveVideos || []) {
        const hrFolderPath = f.folderPath || f.folder_path || "";
        const hrRole = detectHiResSubfolderRole(hrFolderPath, f.name || "");
        if (hrRole) {
          inlineHiResVideos.push({ ...f, _hrRole: hrRole });
        } else {
          driveFiles.push(f);
        }
      }

      // 3. Cek file yang sudah ter-index di Supabase (paginasi penuh agar bebas limit 1000 PostgREST)
      const existingModMap = new Map();
      if (!forceRescan) {
        const { data: existingRows, error: exErr } = await fetchAllEventVideoRows(
          supabase,
          eventRow.id,
          "gdrive_file_id, gdrive_modified_time"
        );
        if (!exErr && Array.isArray(existingRows)) {
          for (const row of existingRows) {
            if (row.gdrive_file_id && row.gdrive_modified_time) {
              existingModMap.set(String(row.gdrive_file_id), new Date(row.gdrive_modified_time).getTime());
            }
          }
        }
      }

      const pendingFiles = [];
      let skippedUnchanged = 0;

      for (const f of driveFiles) {
        if (!forceRescan && existingModMap.has(f.id) && f.modifiedTime) {
          const prevMs = existingModMap.get(f.id);
          const currMs = new Date(f.modifiedTime).getTime();
          if (Number.isFinite(prevMs) && Number.isFinite(currMs) && currMs <= prevMs + 1000) {
            skippedUnchanged += 1;
            continue;
          }
        }
        pendingFiles.push(f);
      }

      const batch = pendingFiles.slice(offset, offset + batchSize);
      const errors = [];
      const rowsToUpsert = [];
      const updatedFileIds = [];
      let syncedWithBib = 0;
      let syncedNoBib = 0;
      let syncedWithGps = 0;
      let syncedWithForm = 0;

      // 4. Fetch 128 KB pertama (Range: bytes=0-131071) per MP4 dengan concurrency 5
      await mapWithConcurrency(batch, 5, async (file) => {
        let mp4Meta = null;
        try {
          mp4Meta = await fetchAndParseDriveMp4Header(file, auth);
        } catch (err) {
          errors.push(`${file.name}: ${err.message}`);
          // Tetap fallback ke nama file agar video tidak hilang dari galeri
          mp4Meta = null;
        }

        const built = buildIndexedVideoRows(eventRow.id, file, mp4Meta);
        if (effectiveCustomSpot) {
          for (const r of built.rows) {
            r.spot_name = effectiveCustomSpot;
          }
        }
        if (built.mergedBibs.length > 0) syncedWithBib += 1;
        else syncedNoBib += 1;
        if (built.hasGps) syncedWithGps += 1;

        updatedFileIds.push(file.id);
        let fileHasForm = false;
        for (const r of built.rows) {
          const fObj = extractFormFromRow(r);
          if (fObj) {
            fileHasForm = true;
            r.form_json = fObj;
            r.form_score = fObj.score;
            r.form_grade = fObj.grade || null;
            r.form_cadence_est = fObj.cadence_est;
            r.form_sym = fObj.sym;
            r.form_view = fObj.view || null;
          }
          rowsToUpsert.push(r);
        }
        if (fileHasForm) syncedWithForm += 1;
      });

      // 5. Pertahankan tautan Hi-Res & Form JSON yang sudah ada sebelum menghapus & upsert ulang batch ini
      if (updatedFileIds.length > 0) {
        try {
          const { data: prevHiResRows, error: prevHrErr } = await supabase
            .from("bib_videos")
            .select("gdrive_file_id, hires_normal_drive_id, hires_normal_url, hires_normal_size, hires_slowmo_drive_id, hires_slowmo_url, hires_slowmo_size, form_json_drive_id, form_json_url, has_hires, form_json, form_score, form_grade, form_cadence_est, form_sym, form_view")
            .eq("event_id", eventRow.id)
            .in("gdrive_file_id", updatedFileIds)
            .limit(2000);
          if (!prevHrErr && Array.isArray(prevHiResRows) && prevHiResRows.length > 0) {
            const prevByFid = new Map();
            for (const pr of prevHiResRows) {
              if (pr?.gdrive_file_id && !prevByFid.has(pr.gdrive_file_id)) {
                prevByFid.set(pr.gdrive_file_id, pr);
              }
            }
            for (const r of rowsToUpsert) {
              const pr = prevByFid.get(r.gdrive_file_id);
              if (!pr) continue;
              if (pr.hires_normal_drive_id) r.hires_normal_drive_id = pr.hires_normal_drive_id;
              if (pr.hires_normal_url) r.hires_normal_url = pr.hires_normal_url;
              if (pr.hires_normal_size != null) r.hires_normal_size = pr.hires_normal_size;
              if (pr.hires_slowmo_drive_id) r.hires_slowmo_drive_id = pr.hires_slowmo_drive_id;
              if (pr.hires_slowmo_url) r.hires_slowmo_url = pr.hires_slowmo_url;
              if (pr.hires_slowmo_size != null) r.hires_slowmo_size = pr.hires_slowmo_size;
              if (pr.form_json_drive_id) r.form_json_drive_id = pr.form_json_drive_id;
              if (pr.form_json_url) r.form_json_url = pr.form_json_url;
              if (pr.has_hires) r.has_hires = true;
              if (!r.form_json && pr.form_json) {
                r.form_json = pr.form_json;
                r.form_score = pr.form_score;
                r.form_grade = pr.form_grade;
                r.form_cadence_est = pr.form_cadence_est;
                r.form_sym = pr.form_sym;
                r.form_view = pr.form_view;
              }
            }
          }
        } catch {}

        await supabase
          .from("bib_videos")
          .delete()
          .eq("event_id", eventRow.id)
          .in("gdrive_file_id", updatedFileIds);
      }

      let usedLegacyVideoSchema = false;
      if (rowsToUpsert.length > 0) {
        for (let i = 0; i < rowsToUpsert.length; i += 150) {
          const chunk = rowsToUpsert.slice(i, i + 150);
          let { error: upErr } = await supabase
            .from("bib_videos")
            .upsert(chunk, { onConflict: "event_id,bib_code,gdrive_file_id" });
          if (isMissingColumnError(upErr)) {
            usedLegacyVideoSchema = true;
            const legacyChunk = chunk.map((r) => ({
              event_id: r.event_id,
              bib_code: r.bib_code,
              bib_digits: r.bib_digits,
              all_bibs: r.all_bibs,
              file_name: r.file_name,
              gdrive_file_id: r.gdrive_file_id,
              captured_time: r.captured_time,
              raw_meta: r.raw_meta
            }));
            const fbUp = await supabase
              .from("bib_videos")
              .upsert(legacyChunk, { onConflict: "event_id,bib_code,gdrive_file_id" });
            upErr = fbUp.error;
          }
          if (upErr) {
            return res.status(500).json({
              error:
                "Gagal upsert metadata video ke Supabase. Pastikan migrasi SQL terbaru sudah dijalankan beserta NOTIFY pgrst, 'reload schema'.",
              detail: upErr.message
            });
          }
        }
      }

      const nextOffset = offset + batch.length;
      const hasMore = nextOffset < pendingFiles.length;
      let syncedFormJsonCount = 0;
      let syncedInlineHiResCount = 0;
      let prunedDeletedCount = 0;
      let v16SchemaMissing = false;

      if (!hasMore) {
        // 5B. Prune baris video di Supabase yang file-nya sudah dihapus dari folder Drive Preview
        try {
          const driveFileIdSet = new Set((driveFiles || []).map((f) => String(f.id || "").trim()).filter(Boolean));
          if (driveFileIdSet.size > 0) {
            const { data: dbIdsRows } = await fetchAllEventVideoRows(supabase, eventRow.id, "id, gdrive_file_id");
            const staleIds = (dbIdsRows || [])
              .filter((r) => r?.gdrive_file_id && !driveFileIdSet.has(String(r.gdrive_file_id).trim()))
              .map((r) => r.id);
            if (staleIds.length > 0) {
              for (let i = 0; i < staleIds.length; i += 250) {
                await supabase.from("bib_videos").delete().in("id", staleIds.slice(i, i + 250));
              }
              prunedDeletedCount = staleIds.length;
            }
          }
        } catch {}
        // 6. Auto-scan file *_Form Analyzer.json di folder Preview yang sama (+ subfolder Hi-Res bila ada)
        try {
          const jsonFilesFound = [];
          const visitedDirs = new Set();
          const dirQueue = [{ id: folderId, path: "", depth: 0 }];

          while (dirQueue.length > 0 && jsonFilesFound.length < 1500) {
            const cur = dirQueue.shift();
            if (!cur?.id || visitedDirs.has(cur.id)) continue;
            visitedDirs.add(cur.id);

            let pageToken = "";
            do {
              const jUrl = new URL("https://www.googleapis.com/drive/v3/files");
              jUrl.searchParams.set(
                "q",
                `'${cur.id}' in parents and trashed = false and (mimeType = 'application/vnd.google-apps.folder' or mimeType = 'application/json' or name contains '.json')`
              );
              jUrl.searchParams.set("fields", "nextPageToken,files(id,name,mimeType,size,webViewLink)");
              jUrl.searchParams.set("pageSize", "1000");
              jUrl.searchParams.set("supportsAllDrives", "true");
              jUrl.searchParams.set("includeItemsFromAllDrives", "true");
              if (pageToken) jUrl.searchParams.set("pageToken", pageToken);

              const jHeaders = {};
              if (auth.mode === "service_account" && auth.accessToken) {
                jHeaders.Authorization = `Bearer ${auth.accessToken}`;
              } else if (auth.apiKey) {
                jUrl.searchParams.set("key", auth.apiKey);
              }
              const jCtrl = new AbortController();
              const jTimer = setTimeout(() => jCtrl.abort(), 3800);
              let jRes;
              try {
                jRes = await fetch(jUrl.toString(), { headers: jHeaders, signal: jCtrl.signal });
              } catch {
                clearTimeout(jTimer);
                break;
              }
              clearTimeout(jTimer);
              if (!jRes.ok) break;
              const jJson = await jRes.json().catch(() => ({}));
              for (const f of jJson.files || []) {
                if (f.mimeType === "application/vnd.google-apps.folder") {
                  if (cur.depth < 3) {
                    dirQueue.push({ id: f.id, path: cur.path ? `${cur.path}/${f.name}` : f.name, depth: cur.depth + 1 });
                  }
                } else if (classifyDriveAssetFile(f.name, cur.path, "form_json") === "form_json") {
                  jsonFilesFound.push({
                    id: f.id,
                    name: String(f.name || "").trim(),
                    viewUrl: f.webViewLink || `https://drive.google.com/file/d/${encodeURIComponent(f.id)}/view`,
                    stem: extractClipStem(f.name)
                  });
                }
              }
              pageToken = jJson.nextPageToken || "";
            } while (pageToken && jsonFilesFound.length < 1500);
          }

          if (jsonFilesFound.length > 0 || inlineHiResVideos.length > 0) {
            const { data: evVidRows } = await fetchAllEventVideoRows(supabase, eventRow.id, "*");

            const byStem = new Map();
            for (const vr of evVidRows || []) {
              const rawStems = [extractClipStem(vr.orig_name), extractClipStem(vr.file_name)].filter(Boolean);
              const stems = new Set();
              for (const rs of rawStems) {
                for (const al of expandCameraStemAliases(rs)) stems.add(al);
              }
              for (const st of stems) {
                if (!byStem.has(st)) byStem.set(st, []);
                byStem.get(st).push(vr);
              }
            }

            const patchByRowId = new Map();
            const ensurePatch = (id) => {
              if (!patchByRowId.has(id)) patchByRowId.set(id, {});
              return patchByRowId.get(id);
            };

            // Cocokkan & baca hero_metrics (hanya 32 KB awal bila skor belum ada -> 100x lebih cepat!)
            const jsonScanStartMs = Date.now();
            await mapWithConcurrency(jsonFilesFound.slice(0, 200), 8, async (jf) => {
              let targets = (jf.stem && byStem.get(jf.stem)) || [];
              let parsedV2 = null;
              const needsFormScore = targets.length === 0 || targets.some((t) => t.form_score == null);
              if (needsFormScore && Date.now() - jsonScanStartMs < 3800) {
                parsedV2 = await fetchDriveJsonHeroFast(jf.id, auth, 2800);
                if (targets.length === 0 && parsedV2?.stem) {
                  targets = byStem.get(parsedV2.stem) || [];
                }
              }
              if (targets.length === 0) return;
              syncedFormJsonCount += 1;

              for (const tr of targets) {
                const p = ensurePatch(tr.id);
                p.form_json_drive_id = jf.id;
                p.form_json_url = jf.viewUrl;
                if (parsedV2?.form) {
                  p.form_json = parsedV2.form;
                  p.form_score = parsedV2.form.score;
                  p.form_grade = parsedV2.form.grade || null;
                  p.form_cadence_est = parsedV2.form.cadence_est;
                  p.form_sym = parsedV2.form.sym;
                  p.form_view = parsedV2.form.view || null;
                }
              }
            });

            // Cocokkan video di subfolder Hi-Res (mis. hires/C0502/C0502_Grading.mp4 & C0502_Slowmo.mp4, termasuk CO523 <-> C0523)
            const inlineBuckets = new Map();
            for (const hvf of inlineHiResVideos) {
              const fPath = hvf.folderPath || hvf.folder_path || "";
              const cands = resolveAssetCandidateStems(hvf.name, fPath, "");
              const matchedSt = cands.find((st) => byStem.has(st)) || "";
              if (!matchedSt) continue;
              if (!inlineBuckets.has(matchedSt)) {
                inlineBuckets.set(matchedSt, { explicitNormal: null, explicitSlowmo: null, autoVideos: [] });
              }
              inlineBuckets.get(matchedSt).autoVideos.push({
                id: hvf.id,
                name: hvf.name,
                size: hvf.size != null ? Number(hvf.size) : null,
                folderPath: fPath,
                viewUrl: `https://drive.google.com/file/d/${encodeURIComponent(hvf.id)}/view`
              });
            }
            for (const [st, bkt] of inlineBuckets.entries()) {
              const targets = byStem.get(st) || [];
              if (targets.length === 0) continue;
              const { normal: resN, slowmo: resS } = resolveBucketVideosSmart(bkt);
              let linkedThis = false;
              for (const tr of targets) {
                const p = ensurePatch(tr.id);
                if (resN && resN.id !== tr.gdrive_file_id) {
                  p.hires_normal_drive_id = resN.id;
                  p.hires_normal_url = resN.viewUrl;
                  p.hires_normal_size = resN.size;
                  p.has_hires = true;
                  linkedThis = true;
                }
                if (resS && resS.id !== tr.gdrive_file_id) {
                  p.hires_slowmo_drive_id = resS.id;
                  p.hires_slowmo_url = resS.viewUrl;
                  p.hires_slowmo_size = resS.size;
                  p.has_hires = true;
                  linkedThis = true;
                }
              }
              if (linkedThis) syncedInlineHiResCount += 1;
            }

            // Simpan seluruh patch ke Supabase (fallback jika kolom v16 belum dimigrasi)
            await mapWithConcurrency(Array.from(patchByRowId.entries()), 8, async ([rowId, patch]) => {
              const { error: uErr } = await supabase.from("bib_videos").update(patch).eq("id", rowId);
              if (isMissingColumnError(uErr)) {
                v16SchemaMissing = true;
                const fbPatch = {};
                if (patch.form_json) fbPatch.form_json = patch.form_json;
                if (patch.form_score != null) fbPatch.form_score = patch.form_score;
                if (patch.form_grade) fbPatch.form_grade = patch.form_grade;
                if (patch.form_cadence_est != null) fbPatch.form_cadence_est = patch.form_cadence_est;
                if (patch.form_sym != null) fbPatch.form_sym = patch.form_sym;
                if (patch.form_view) fbPatch.form_view = patch.form_view;
                if (Object.keys(fbPatch).length > 0) {
                  await supabase.from("bib_videos").update(fbPatch).eq("id", rowId);
                }
              }
            });
          }
        } catch (autoAssetErr) {
          errors.push(`Auto-scan JSON/Hi-Res: ${autoAssetErr?.message || autoAssetErr}`);
        }

        await supabase
          .from("bib_events")
          .update({
            last_synced_at: nowIso,
            sync_summary: {
              ...(eventRow?.sync_summary && typeof eventRow.sync_summary === "object" ? eventRow.sync_summary : {}),
              total_drive_files: driveFiles.length,
              skipped_unchanged: skippedUnchanged,
              pending_total: pendingFiles.length,
              auth_mode: auth.mode,
              last_batch_errors: errors.length,
              custom_spot: effectiveCustomSpot,
              auto_synced_form_json: syncedFormJsonCount,
              auto_synced_hires: syncedInlineHiResCount
            },
            updated_at: nowIso
          })
          .eq("id", eventRow.id)
          .then(() => {})
          .catch(() => {});
      }

      return res.status(200).json({
        ok: true,
        event_id: eventRow.id,
        event_name: eventRow.event_name,
        auth_mode: auth.mode,
        total_drive_files: driveFiles.length,
        pending_total: pendingFiles.length,
        skipped_unchanged: skippedUnchanged,
        processed_in_batch: batch.length,
        synced_with_bib: syncedWithBib,
        synced_no_bib: syncedNoBib,
        synced_with_gps: syncedWithGps,
        synced_with_form: syncedWithForm + syncedFormJsonCount,
        synced_form_json: syncedFormJsonCount,
        synced_hires_auto: syncedInlineHiResCount,
        pruned_deleted: prunedDeletedCount,
        v16_schema_missing: v16SchemaMissing,
        upserted_rows: rowsToUpsert.length,
        next_offset: nextOffset,
        has_more: hasMore,
        legacy_schema_fallback: usedLegacyVideoSchema,
        errors: errors.slice(0, 10)
      });
    }

    // 15C. VG HI-RES & FORM ANALYZER JSON SYNC (Cocokkan stem/kode video ke Normal 1x, Slowmo, & _Form Analyzer.json)
    if (route === "vg-hires-sync") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

      const eventIdInput = Number(body?.event_id);
      if (!Number.isFinite(eventIdInput) || eventIdInput <= 0) {
        return res.status(400).json({ error: "event_id wajib diisi untuk sinkronisasi Hi-Res." });
      }

      const dirOffset = Math.max(0, Math.floor(Number(body?.dir_offset || 0) || 0));
      const dirBatchSize = Math.max(10, Math.min(60, Math.floor(Number(body?.dir_batch_size || 32) || 32)));

      const { data: eventRow, error: evFetchErr } = await supabase
        .from("bib_events")
        .select("*")
        .eq("id", eventIdInput)
        .maybeSingle();

      if (evFetchErr || !eventRow) {
        return res.status(404).json({ error: "Album/event tidak ditemukan." });
      }

      const prevSummary = eventRow?.sync_summary && typeof eventRow.sync_summary === "object" ? eventRow.sync_summary : {};
      const rawHiResBody = String(
        body?.hires_folder_url ?? body?.hires_folder_id ?? body?.combined_folder_url ?? body?.combined_folder_id ?? ""
      ).trim();
      const hiresMainUrlInput = rawHiResBody || String(prevSummary.hires_folder_url || prevSummary.hires_combined_folder_url || "").trim();
      const normalUrlInput = String(body?.hires_normal_folder_url ?? body?.hires_normal_folder_id ?? "").trim();
      const slowmoUrlInput = String(body?.hires_slowmo_folder_url ?? body?.hires_slowmo_folder_id ?? "").trim();
      const formJsonUrlInput = String(body?.form_json_folder_url ?? body?.form_json_folder_id ?? "").trim();

      const combinedFolderId = extractGdriveId(hiresMainUrlInput);
      const normalFolderId = extractGdriveId(normalUrlInput);
      const slowmoFolderId = extractGdriveId(slowmoUrlInput);
      const explicitFormJsonFolderId = extractGdriveId(formJsonUrlInput);
      const previewFolderId = extractGdriveId(eventRow?.gdrive_folder_id || eventRow?.gdrive_folder_url || "");

      if (!combinedFolderId && !normalFolderId && !slowmoFolderId && !explicitFormJsonFolderId && !previewFolderId) {
        return res.status(400).json({
          error: "Masukkan Link / ID Folder Google Drive Hi-Res terlebih dahulu."
        });
      }

      let auth;
      try {
        auth = await resolveDriveAuth();
      } catch (authErr) {
        return res.status(400).json({ error: authErr.message || "Auth Google Drive belum terkonfigurasi." });
      }

      // Ambil SELURUH baris bib_videos album ini (dengan paginasi 1000/halaman — bebas limit PostgREST!)
      const { data: videoRows, error: vrErr } = await fetchAllEventVideoRows(supabase, eventRow.id, "*");
      if (vrErr) {
        return res.status(500).json({ error: "Gagal membaca daftar video album.", detail: vrErr.message });
      }

      const rowsByStem = new Map();
      for (const vr of videoRows || []) {
        const rawStems = [extractClipStem(vr.orig_name), extractClipStem(vr.file_name)].filter(Boolean);
        const stemCandidates = new Set();
        for (const rs of rawStems) {
          for (const al of expandCameraStemAliases(rs)) stemCandidates.add(al);
        }
        for (const st of stemCandidates) {
          if (!rowsByStem.has(st)) rowsByStem.set(st, []);
          rowsByStem.get(st).push(vr);
        }
      }

      const syncStartMs = Date.now();
      let scannedFoldersCount = 0;

      const listSingleDriveDir = async (folderId) => {
        scannedFoldersCount += 1;
        const dirs = [];
        const files = [];
        let pageToken = "";
        do {
          const url = new URL("https://www.googleapis.com/drive/v3/files");
          url.searchParams.set("q", `'${folderId}' in parents and trashed = false`);
          url.searchParams.set("fields", "nextPageToken,files(id,name,mimeType,size,modifiedTime,webViewLink)");
          url.searchParams.set("pageSize", "1000");
          url.searchParams.set("supportsAllDrives", "true");
          url.searchParams.set("includeItemsFromAllDrives", "true");
          if (pageToken) url.searchParams.set("pageToken", pageToken);

          const headers = {};
          if (auth.mode === "service_account" && auth.accessToken) {
            headers.Authorization = `Bearer ${auth.accessToken}`;
          } else if (auth.apiKey) {
            url.searchParams.set("key", auth.apiKey);
          }

          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 5500);
          let resp;
          try {
            resp = await fetch(url.toString(), { headers, signal: ctrl.signal });
          } finally {
            clearTimeout(t);
          }

          if (!resp.ok) {
            const txt = await resp.text().catch(() => "");
            throw new Error(`Google Drive list HTTP ${resp.status}: ${txt.slice(0, 140)}`);
          }
          const json = await resp.json().catch(() => ({}));
          for (const f of Array.isArray(json.files) ? json.files : []) {
            if (f.mimeType === "application/vnd.google-apps.folder") {
              dirs.push({ id: f.id, name: String(f.name || "").trim() });
            } else {
              files.push({
                id: f.id,
                name: String(f.name || "").trim(),
                size: f.size != null ? Number(f.size) : null,
                mimeType: f.mimeType || "",
                viewUrl: f.webViewLink || `https://drive.google.com/file/d/${encodeURIComponent(f.id)}/view`
              });
            }
          }
          pageToken = json.nextPageToken || "";
        } while (pageToken && files.length + dirs.length < 4000);
        return { dirs, files };
      };

      const fetchFolderDisplayName = async (fid) => {
        try {
          const u = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fid)}`);
          u.searchParams.set("fields", "id,name");
          u.searchParams.set("supportsAllDrives", "true");
          const h = {};
          if (auth.mode === "service_account" && auth.accessToken) h.Authorization = `Bearer ${auth.accessToken}`;
          else if (auth.apiKey) u.searchParams.set("key", auth.apiKey);
          const r = await fetch(u.toString(), { headers: h });
          if (!r.ok) return "";
          const j = await r.json().catch(() => ({}));
          return String(j?.name || "").trim();
        } catch {
          return "";
        }
      };

      const scanSubtreeParallel = async (seedDirs, rootName = "", maxDepth = 3) => {
        const outFiles = [];
        const visited = new Set();
        let currentLevel = seedDirs.slice();

        while (currentLevel.length > 0 && outFiles.length < 4000) {
          const nextLevel = [];
          const batchDirs = currentLevel.filter((d) => {
            if (!d?.id || visited.has(d.id)) return false;
            visited.add(d.id);
            return true;
          });
          if (batchDirs.length === 0) break;

          await mapWithConcurrency(batchDirs, 12, async (cur) => {
            const { dirs, files } = await listSingleDriveDir(cur.id);
            for (const sub of dirs) {
              if (cur.depth < maxDepth) {
                nextLevel.push({
                  id: sub.id,
                  path: cur.path ? `${cur.path}/${sub.name}` : sub.name,
                  depth: cur.depth + 1
                });
              }
            }
            for (const f of files) {
              outFiles.push({
                ...f,
                folderPath: cur.path,
                rootFolderName: rootName
              });
            }
          });
          currentLevel = nextLevel;
        }
        return outFiles;
      };

      const assetByStem = new Map();
      const ensureStemBucket = (stem) => {
        if (!assetByStem.has(stem)) {
          assetByStem.set(stem, {
            explicitNormal: null,
            explicitSlowmo: null,
            autoVideos: [],
            form_json: null
          });
        }
        return assetByStem.get(stem);
      };

      const pushAssetFile = (f, explicitRole = "") => {
        const kind = classifyDriveAssetFile(f.name, f.folderPath, explicitRole);
        if (!kind) return;
        const cands = resolveAssetCandidateStems(f.name, f.folderPath, f.rootFolderName);
        if (cands.length === 0) return;
        const matchedStem = cands.find((st) => rowsByStem.has(st)) || cands[0];
        const bucket = ensureStemBucket(matchedStem);
        if (kind === "form_json") {
          if (!bucket.form_json) bucket.form_json = f;
        } else if (explicitRole === "normal") {
          bucket.explicitNormal = f;
        } else if (explicitRole === "slowmo") {
          bucket.explicitSlowmo = f;
        } else {
          if (!bucket.autoVideos.some((x) => x.id === f.id)) {
            bucket.autoVideos.push(f);
          }
        }
      };

      let scannedTotal = 0;
      let totalSubfolders = 0;
      let processedSubfolders = 0;
      let hasMore = false;
      let nextOffset = dirOffset;
      let effectiveCombinedFolderId = combinedFolderId;
      let autoDiscoveredHiResFolder = false;

      try {
        // Auto-discover subfolder 'hires' / 'hi-res' di dalam folder Preview bila link Hi-Res kosong atau sama dengan folder Preview
        if ((!effectiveCombinedFolderId || effectiveCombinedFolderId === previewFolderId) && previewFolderId) {
          const previewTop = await listSingleDriveDir(previewFolderId);
          const hiResSub = previewTop.dirs.find((d) => /^(?:hi[\s_-]?res|highres|full[\s_-]?res|slowmo|normal[\s_-]?1x)$/i.test(d.name.trim()));
          if (hiResSub) {
            effectiveCombinedFolderId = hiResSub.id;
            autoDiscoveredHiResFolder = true;
          }
        }

        // 1. Folder Hi-Res utama (mendukung ratusan subfolder per-klip via paginasi dir_offset!)
        if (effectiveCombinedFolderId) {
          const [rootName, topListing] = await Promise.all([
            fetchFolderDisplayName(effectiveCombinedFolderId),
            listSingleDriveDir(effectiveCombinedFolderId)
          ]);

          // Pada batch pertama (dirOffset === 0), masukkan file yang ada langsung di root folder Hi-Res
          if (dirOffset === 0) {
            scannedTotal += topListing.files.length;
            for (const f of topListing.files) {
              pushAssetFile({ ...f, folderPath: "", rootFolderName: rootName }, "");
            }
          }

          // Urutkan subfolder stabil agar paginasi deterministik
          const sortedDirs = topListing.dirs
            .slice()
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
          totalSubfolders = sortedDirs.length;

          const sliceDirs = sortedDirs.slice(dirOffset, dirOffset + dirBatchSize);
          processedSubfolders = sliceDirs.length;
          nextOffset = dirOffset + sliceDirs.length;
          hasMore = nextOffset < totalSubfolders;

          if (sliceDirs.length > 0) {
            const subFiles = await scanSubtreeParallel(
              sliceDirs.map((d) => ({ id: d.id, path: d.name, depth: 1 })),
              rootName,
              4
            );
            scannedTotal += subFiles.length;
            for (const f of subFiles) {
              pushAssetFile(f, "");
            }
          }
        }

        // 2. Folder opsional terpisah & scan JSON dari folder Preview hanya pada batch 0
        if (dirOffset === 0) {
          const extraTargets = [];
          if (normalFolderId) extraTargets.push({ id: normalFolderId, role: "normal" });
          if (slowmoFolderId) extraTargets.push({ id: slowmoFolderId, role: "slowmo" });
          if (explicitFormJsonFolderId) {
            extraTargets.push({ id: explicitFormJsonFolderId, role: "form_json" });
          } else if (previewFolderId && previewFolderId !== combinedFolderId) {
            extraTargets.push({ id: previewFolderId, role: "form_json" });
          }

          if (extraTargets.length > 0) {
            await Promise.all(
              extraTargets.map(async (t) => {
                const rName = await fetchFolderDisplayName(t.id);
                const listed = await scanSubtreeParallel([{ id: t.id, path: "", depth: 0 }], rName, 3);
                scannedTotal += listed.length;
                for (const f of listed) {
                  pushAssetFile(f, t.role);
                }
              })
            );
          }
        }
      } catch (scanErr) {
        return res.status(502).json({ error: `Gagal memindai folder Google Drive: ${scanErr.message}` });
      }

      // Baca cepat 32 KB awal _Form Analyzer.json bila baris videonya belum punya form_score
      const jsonJobsToFetch = [];
      for (const [stem, bucket] of assetByStem.entries()) {
        if (!bucket.form_json) continue;
        const rows = rowsByStem.get(stem);
        const needsParse = !rows || rows.length === 0 || rows.some((r) => r.form_score == null);
        if (needsParse) {
          jsonJobsToFetch.push({ stem, file: bucket.form_json });
        }
      }

      const parsedFormByStem = new Map();
      if (jsonJobsToFetch.length > 0) {
        await mapWithConcurrency(jsonJobsToFetch.slice(0, 120), 8, async (job) => {
          if (Date.now() - syncStartMs > 6800) return;
          const parsed = await fetchDriveJsonHeroFast(job.file.id, auth, 3000);
          if (parsed) parsedFormByStem.set(job.stem, parsed);
        });
      }

      let matchedNormal = 0;
      let matchedSlowmo = 0;
      let matchedFormJson = 0;
      const unmatchedStems = [];
      const updatesByRowId = new Map();

      for (const [stem, bucket] of assetByStem.entries()) {
        const parsedV2 = parsedFormByStem.get(stem) || null;
        const targetRows =
          rowsByStem.get(stem) ||
          (parsedV2?.stem ? rowsByStem.get(parsedV2.stem) : null) ||
          [];
        if (!targetRows || targetRows.length === 0) {
          if (unmatchedStems.length < 15) unmatchedStems.push(stem);
          continue;
        }

        const { normal: resolvedNormal, slowmo: resolvedSlowmo } = resolveBucketVideosSmart(bucket);
        let gotNormal = false;
        let gotSlowmo = false;
        let gotJson = false;

        for (const tr of targetRows) {
          const patch = updatesByRowId.get(tr.id) || {};
          if (resolvedNormal && resolvedNormal.id !== tr.gdrive_file_id) {
            patch.hires_normal_drive_id = resolvedNormal.id;
            patch.hires_normal_url = resolvedNormal.viewUrl;
            patch.hires_normal_size = resolvedNormal.size;
            gotNormal = true;
          }
          if (resolvedSlowmo && resolvedSlowmo.id !== tr.gdrive_file_id) {
            patch.hires_slowmo_drive_id = resolvedSlowmo.id;
            patch.hires_slowmo_url = resolvedSlowmo.viewUrl;
            patch.hires_slowmo_size = resolvedSlowmo.size;
            gotSlowmo = true;
          }
          if (bucket.form_json) {
            patch.form_json_drive_id = bucket.form_json.id;
            patch.form_json_url = bucket.form_json.viewUrl;
            gotJson = true;
          }
          const finalHasHiRes = Boolean(
            patch.hires_normal_drive_id ||
            patch.hires_slowmo_drive_id ||
            tr.hires_normal_drive_id ||
            tr.hires_slowmo_drive_id ||
            tr.has_hires
          );
          if (finalHasHiRes) patch.has_hires = true;

          if (parsedV2?.form) {
            patch.form_json = parsedV2.form;
            patch.form_score = parsedV2.form.score;
            patch.form_grade = parsedV2.form.grade || null;
            patch.form_cadence_est = parsedV2.form.cadence_est;
            patch.form_sym = parsedV2.form.sym;
            patch.form_view = parsedV2.form.view || null;
          }

          if (Object.keys(patch).length > 0) {
            updatesByRowId.set(tr.id, patch);
          }
        }
        if (gotNormal) matchedNormal += 1;
        if (gotSlowmo) matchedSlowmo += 1;
        if (gotJson) matchedFormJson += 1;
      }

      let updatedRowsCount = 0;
      const updateEntries = Array.from(updatesByRowId.entries());
      let schemaErrorMsg = null;

      await mapWithConcurrency(updateEntries, 12, async ([rowId, patch]) => {
        const { error: uErr } = await supabase
          .from("bib_videos")
          .update(patch)
          .eq("id", rowId);
        if (uErr) {
          if (isMissingColumnError(uErr)) {
            schemaErrorMsg = uErr.message;
          }
        } else {
          updatedRowsCount += 1;
        }
      });

      if (schemaErrorMsg && updatedRowsCount === 0) {
        return res.status(500).json({
          error: "Kolom Hi-Res belum ada di Supabase. Jalankan file supabase_hires_form_v16_migration.sql terlebih dahulu di SQL Editor.",
          detail: schemaErrorMsg
        });
      }

      if (!hasMore) {
        const nextSummary = {
          ...prevSummary,
          ...(effectiveCombinedFolderId ? { hires_folder_url: (combinedFolderId && hiresMainUrlInput) ? hiresMainUrlInput : `https://drive.google.com/drive/folders/${effectiveCombinedFolderId}`, hires_combined_folder_url: (combinedFolderId && hiresMainUrlInput) ? hiresMainUrlInput : `https://drive.google.com/drive/folders/${effectiveCombinedFolderId}` } : {}),
          ...(normalFolderId ? { hires_normal_folder_url: normalUrlInput || `https://drive.google.com/drive/folders/${normalFolderId}` } : {}),
          ...(slowmoFolderId ? { hires_slowmo_folder_url: slowmoUrlInput || `https://drive.google.com/drive/folders/${slowmoFolderId}` } : {}),
          ...(explicitFormJsonFolderId ? { form_json_folder_url: formJsonUrlInput || `https://drive.google.com/drive/folders/${explicitFormJsonFolderId}` } : {}),
          hires_last_synced_at: new Date().toISOString(),
          hires_matched_normal: Number(body?.acc_normal || 0) + matchedNormal,
          hires_matched_slowmo: Number(body?.acc_slowmo || 0) + matchedSlowmo,
          hires_matched_form_json: Number(body?.acc_form_json || 0) + matchedFormJson
        };

        await supabase
          .from("bib_events")
          .update({ sync_summary: nextSummary, updated_at: new Date().toISOString() })
          .eq("id", eventRow.id)
          .then(() => {})
          .catch(() => {});
      }

      return res.status(200).json({
        ok: true,
        event_id: eventRow.id,
        event_name: eventRow.event_name,
        total_album_rows: (videoRows || []).length,
        total_subfolders: totalSubfolders,
        processed_subfolders: processedSubfolders,
        dir_offset: dirOffset,
        next_offset: nextOffset,
        has_more: hasMore,
        scanned_folders: scannedFoldersCount,
        scanned_files: scannedTotal,
        elapsed_ms: Date.now() - syncStartMs,
        unique_stems_found: assetByStem.size,
        matched_normal: matchedNormal,
        matched_slowmo: matchedSlowmo,
        matched_form_json: matchedFormJson,
        updated_rows: updatedRowsCount,
        auto_discovered_hires: autoDiscoveredHiResFolder,
        unmatched_samples: unmatchedStems
      });
    }

    // 16. VG SOCIAL & CP LINKS SYNC (Dari Google Apps Script -> Website & Bot Telegram)
    if (route === "vg-social-sync") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const rawSocial = body?.social_links && typeof body.social_links === "object" ? body.social_links : body;
      const savedSocial = await saveSocialLinks(supabase, rawSocial);
      return res.status(200).json({
        ok: true,
        social_links: savedSocial
      });
    }

    // 17. VG LIVE TRACKING CONTROL (Start / Continue / Pause / Resume / Stop dari Website)
    if (route === "vg-live-ctrl") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const action = String(body?.action || "").toLowerCase();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const { data: vg } = await supabase
        .from("videographers")
        .select("*")
        .eq("telegram_id", vgId)
        .maybeSingle();

      if (!vg) {
        return res.status(404).json({ error: "Profil videografer tidak ditemukan." });
      }

      if (action === "update_notif_prefs") {
        const enabled = body?.enabled !== false;
        const radiusM = Math.max(100, Math.min(1000, Math.round(Number(body?.radiusM || 300))));
        const prevSnap =
          vg.last_run_snapshot && typeof vg.last_run_snapshot === "object"
            ? vg.last_run_snapshot
            : {};
        const nextSnap = {
          ...prevSnap,
          notif_prefs: { enabled, radiusM }
        };

        const { data: updated, error: uErr } = await supabase
          .from("videographers")
          .update({ last_run_snapshot: nextSnap, updated_at: nowIso })
          .eq("telegram_id", vgId)
          .select()
          .maybeSingle();
        if (uErr) return res.status(500).json({ error: "Gagal menyimpan pengaturan notifikasi.", detail: uErr.message });
        return res.status(200).json({
          ok: true,
          videographer: updated,
          notifPrefs: { enabled, radiusM }
        });
      }

      if (action === "switch_to_telegram") {
        const reusable = await findReusableLiveLocationForUser(supabase, vgId, nowMs);
        if (vg.is_live) {
          const nextMsgId = reusable ? reusable.session_msg_id : null;
          const { data: updatedVg } = await supabase
            .from("videographers")
            .update({
              live_msg_id: nextMsgId,
              live_expires_at: reusable?.live_expires_at || null,
              live_updated_at: nowIso,
              updated_at: nowIso
            })
            .eq("telegram_id", vgId)
            .select()
            .maybeSingle();

          return res.status(200).json({
            ok: true,
            active_source: "telegram",
            needs_live_loc: !reusable,
            videographer: updatedVg || vg
          });
        }
        return res.status(200).json({
          ok: true,
          active_source: "telegram",
          needs_live_loc: !reusable,
          videographer: vg
        });
      }

      if (action === "pause") {
        if (!vg.is_live) return res.status(400).json({ error: "Live Tracking videografer belum aktif." });
        const { data: updated, error: uErr } = await supabase
          .from("videographers")
          .update({ is_paused: true, paused_at: nowIso, live_updated_at: nowIso, updated_at: nowIso })
          .eq("telegram_id", vgId)
          .select()
          .maybeSingle();
        if (uErr) return res.status(500).json({ error: "Gagal pause live tracking.", detail: uErr.message });
        return res.status(200).json({ ok: true, videographer: updated });
      }

      if (action === "resume") {
        if (!vg.is_live) return res.status(400).json({ error: "Live Tracking videografer belum aktif." });
        const extraPauseSec =
          vg.is_paused && vg.paused_at
            ? Math.max(0, (nowMs - new Date(vg.paused_at).getTime()) / 1000)
            : 0;
        const nextTotalPaused = Number(vg.total_paused_sec || 0) + extraPauseSec;

        const { data: updated, error: uErr } = await supabase
          .from("videographers")
          .update({
            is_paused: false,
            paused_at: null,
            total_paused_sec: nextTotalPaused,
            live_updated_at: nowIso,
            updated_at: nowIso
          })
          .eq("telegram_id", vgId)
          .select()
          .maybeSingle();
        if (uErr) return res.status(500).json({ error: "Gagal melanjutkan live tracking.", detail: uErr.message });

        await touchLastTrackPoint(supabase, "vg_track_points", vgId, nowIso);
        await supabase.from("user_sessions").upsert(
          { telegram_id: vgId, role: "videographer", bot_state: "vg_just_resumed", updated_at: nowIso },
          { onConflict: "telegram_id" }
        );
        return res.status(200).json({ ok: true, videographer: updated });
      }

      if (action === "start" || action === "continue") {
        const reusable = await findReusableLiveLocationForUser(supabase, vgId, nowMs);
        if (!reusable) {
          return res.status(400).json({
            ok: false,
            needs_live_loc: true,
            error: "Live Location Telegram kamu belum aktif. Kirim Share My Live Location sekali di Bot Telegram dulu."
          });
        }

        const routePolylines = await fetchActiveEventRoutes(supabase);
        const snap = vg.last_run_snapshot || null;
        const isContinue =
          action === "continue" &&
          snap &&
          (Number(snap.total_distance_m || 0) > 0 || Number(snap.elapsed_sec || 0) > 0);

        const startSnapped = await snapPointToRoadOrSidewalk(reusable.last_lat, reusable.last_lng, routePolylines);
        const startLat = startSnapped.lat;
        const startLng = startSnapped.lng;

        let patch;
        if (isContinue) {
          const elapsedSec = Math.max(0, Number(snap.elapsed_sec || 0));
          const totalDistM = Math.max(0, Number(snap.total_distance_m || 0));
          patch = {
            lat: startLat,
            lng: startLng,
            total_distance_m: totalDistM,
            avg_pace_sec: Number(snap.avg_pace_sec || 0),
            started_at: new Date(nowMs - elapsedSec * 1000).toISOString(),
            is_paused: false,
            paused_at: null,
            total_paused_sec: 0,
            is_live: true,
            live_msg_id: reusable.session_msg_id,
            live_expires_at: reusable.live_expires_at || null,
            live_updated_at: nowIso,
            updated_at: nowIso
          };
        } else {
          patch = {
            lat: startLat,
            lng: startLng,
            total_distance_m: 0,
            avg_pace_sec: 0,
            started_at: nowIso,
            is_paused: false,
            paused_at: null,
            total_paused_sec: 0,
            is_live: true,
            live_msg_id: reusable.session_msg_id,
            live_expires_at: reusable.live_expires_at || null,
            live_updated_at: nowIso,
            updated_at: nowIso
          };
        }

        const { data: updated, error: uErr } = await supabase
          .from("videographers")
          .update(patch)
          .eq("telegram_id", vgId)
          .select()
          .maybeSingle();
        if (uErr) return res.status(500).json({ error: "Gagal memulai live tracking.", detail: uErr.message });

        await supabase.from("vg_track_points").delete().eq("telegram_id", vgId);
        if (isContinue && Array.isArray(snap.track_points) && snap.track_points.length > 0) {
          const rows = snap.track_points.slice(-400).map((pt) => ({
            telegram_id: vgId,
            lat: Number(pt[0]),
            lng: Number(pt[1]),
            recorded_at: nowIso
          }));
          rows.push({ telegram_id: vgId, lat: startLat, lng: startLng, recorded_at: nowIso });
          await supabase.from("vg_track_points").insert(rows);
        } else {
          await supabase.from("vg_track_points").insert({
            telegram_id: vgId,
            lat: startLat,
            lng: startLng,
            recorded_at: nowIso
          });
        }

        await supabase.from("user_sessions").upsert(
          { telegram_id: vgId, role: "videographer", bot_state: "vg_just_resumed", updated_at: nowIso },
          { onConflict: "telegram_id" }
        );

        return res.status(200).json({ ok: true, videographer: updated, continued: Boolean(isContinue) });
      }

      if (action === "stop") {
        const hadLive = Boolean(vg.is_live || vg.lat != null);
        const { data: pts } = await supabase
          .from("vg_track_points")
          .select("lat, lng, recorded_at")
          .eq("telegram_id", vgId)
          .order("id", { ascending: true })
          .limit(500);
        const vgPts = Array.isArray(pts) ? pts : [];

        let effEndMs = nowMs;
        if (hadLive && !vg.is_paused && vgPts.length > 0) {
          const lastPtMs = vgPts[vgPts.length - 1]?.recorded_at
            ? new Date(vgPts[vgPts.length - 1].recorded_at).getTime()
            : 0;
          if (Number.isFinite(lastPtMs) && lastPtMs > 0 && nowMs - lastPtMs > 25000) {
            effEndMs = lastPtMs;
          }
        }

        const totalDistM = Number(vg.total_distance_m || 0);
        const activeSec = hadLive ? calcActiveElapsedSec(vg, effEndMs) : 0;
        const distKmNum = totalDistM / 1000;
        const finalPaceSec =
          distKmNum >= 0.05 && activeSec > 0 ? activeSec / distKmNum : Number(vg.avg_pace_sec || 0);

        let snapshot = vg.last_run_snapshot || null;
        const prevVgNotifPrefs = vg?.last_run_snapshot?.notif_prefs || null;
        if (hadLive) {
          snapshot = {
            total_distance_m: totalDistM,
            elapsed_sec: activeSec,
            avg_pace_sec: finalPaceSec,
            last_lat: vg.lat,
            last_lng: vg.lng,
            track_points: vgPts.map((p) => [p.lat, p.lng]),
            session_msg_id: Number(vg.live_msg_id) > 0 ? vg.live_msg_id : null,
            live_expires_at: vg.live_expires_at || null,
            last_live_at: vg.live_updated_at || nowIso,
            ...(prevVgNotifPrefs ? { notif_prefs: prevVgNotifPrefs } : {}),
            saved_at: nowIso,
            run_date: getWibDateStr()
          };
        }

        await supabase.from("vg_track_points").delete().eq("telegram_id", vgId);

        const { data: updated, error: uErr } = await supabase
          .from("videographers")
          .update({
            is_live: false,
            lat: null,
            lng: null,
            live_msg_id: null,
            live_expires_at: null,
            is_paused: false,
            paused_at: null,
            live_updated_at: nowIso,
            last_run_snapshot: snapshot,
            updated_at: nowIso
          })
          .eq("telegram_id", vgId)
          .select()
          .maybeSingle();
        if (uErr) return res.status(500).json({ error: "Gagal stop live tracking.", detail: uErr.message });

        const kmStr = distKmNum.toFixed(2);
        const timeStr = formatSecondsHMS(activeSec);
        const paceStr = formatPaceStr(finalPaceSec);

        await sendTgHtmlMessage(
          vgId,
          [
            "<b>🏁 Live Tracking Videografer Dihentikan dari Web!</b>",
            "",
            ...(hadLive
              ? [
                  `📏 Jarak tercatat: <b>${kmStr} km</b>`,
                  `⏱️ Time: <b>${timeStr}</b>`,
                  `⚡ Average Pace: <b>${paceStr}</b>`,
                  ""
                ]
              : []),
            "Pin live &amp; rute kamu sudah dihapus dari peta."
          ].join("\n"),
          {
            inline_keyboard: [
              ...(hadLive ? [[{ text: "📂 Koreksi Overlay (GPX / FIT)", callback_data: "correct_overlay_gpx" }]] : []),
              ...(hadLive ? [[{ text: "▶️ Lanjutkan Live Sebelumnya", callback_data: "vg_continue_last" }]] : []),
              [{ text: "🎥 Menu Videografer", callback_data: "menu_videografer" }]
            ]
          }
        );

        if (hadLive) {
          await sendOverlayPngToTelegram(
            vgId,
            {
              name: vg.name || "VIDEOGRAPHER",
              bib: "",
              community: "",
              total_distance_m: totalDistM,
              started_at: vg.started_at,
              is_paused: vg.is_paused,
              paused_at: vg.paused_at,
              total_paused_sec: vg.total_paused_sec,
              avg_pace_sec: finalPaceSec
            },
            effEndMs
          );
        }

        return res.status(200).json({
          ok: true,
          videographer: updated,
          km: kmStr,
          time: timeStr,
          pace: paceStr
        });
      }

      return res.status(400).json({ error: `Aksi vg-live-ctrl '${action}' tidak dikenal.` });
    }

    return res.status(404).json({ error: `Route '${route}' tidak ditemukan.` });
  } catch (err) {
    console.error(`api/app [${route}] error:`, err);
    return res.status(500).json({ error: err?.message || "Terjadi kesalahan server." });
  }
}
