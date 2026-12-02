import { createClient } from "@supabase/supabase-js";
import crypto from "crypto";
import { cleanupInactiveRunners } from "../lib/cleanup.js";
import { snapPointToRoadOrSidewalk, alignSegmentToRoad } from "../lib/road-snap.js";
import { sendOverlayPngToTelegram, formatMovingTime, calcActiveElapsedSec, formatSecondsHMS, generateRunOverlayPng, formatOverlayPace } from "../lib/overlay-gen.js";
import { parseActivityFile } from "../lib/activity-parser.js";
import { getSocialLinks, buildTelegramSocialRows } from "../lib/social-settings.js";
import {
  BROWSER_GPS_MSG_ID,
  makeRunnerToken,
  parseSnapshotObj,
  preserveRunnerSnapMeta,
  findRunnerProfileByPin,
  hasReusableLiveLocation,
  findReusableLiveLocationForUser,
  fetchActiveEventRoutes
} from "../lib/live-auth.js";
import {
  checkAndNotifyRunnerNearVideographer,
  checkAndNotifyRunnersNearLiveVg,
  notifyVideographersRunnerStartedLive,
  checkAndNotifyVideographersRunnerNear
} from "../lib/proximity-alert.js";

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatPace(secPerKm) {
  if (!secPerKm || !Number.isFinite(secPerKm) || secPerKm <= 0 || secPerKm > 3600) {
    return "--:-- /km";
  }
  const mins = Math.floor(secPerKm / 60);
  const secs = Math.round(secPerKm % 60);
  if (secs === 60) return `${mins + 1}:00 /km`;
  return `${mins}:${String(secs).padStart(2, "0")} /km`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function getWibDateStr() {
  const now = new Date();
  const wib = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  return wib.toISOString().slice(0, 10);
}

function getAppBaseUrl(req) {
  if (process.env.APP_URL) {
    return process.env.APP_URL.replace(/\/+$/, "");
  }
  const host = req.headers?.["x-forwarded-host"] || req.headers?.host;
  if (host) {
    const proto = req.headers?.["x-forwarded-proto"] || "https";
    return `${proto}://${host}`.replace(/\/+$/, "");
  }
  return "https://wans-run-tracker.vercel.app";
}

function generateAccessToken() {
  return crypto.randomBytes(18).toString("hex");
}

function isValidLatLng(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

function isAllowedGoogleMapsUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return (
      h === "maps.app.goo.gl" ||
      h === "goo.gl" ||
      h === "g.page" ||
      h === "consent.google.com" ||
      /^maps\.google\.[a-z.]+$/.test(h) ||
      /^(www\.)?google\.[a-z.]+$/.test(h)
    );
  } catch {
    return false;
  }
}

function cleanPlaceLabel(raw) {
  if (!raw) return "";
  let s = String(raw)
    .replace(/\+/g, " ")
    .replace(/\s*[·\-|]\s*Google Maps.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (/^\d+°\d+'[\d.]+"[NS]\s+\d+°\d+'[\d.]+"[EW]$/i.test(s)) return "";
  if (/^-?\d{1,2}\.\d+\s*,\s*-?\d{1,3}\.\d+$/.test(s)) return "";
  if (/^google maps$/i.test(s)) return "";
  return s.slice(0, 60);
}

function extractPlaceNameFromUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const m = u.pathname.match(/\/maps\/place\/([^/]+)/i);
    if (m && m[1]) {
      return cleanPlaceLabel(decodeURIComponent(m[1]));
    }
  } catch {
    // ignore
  }
  return "";
}

function extractCoordsFromMapsUrl(urlStr) {
  if (!urlStr) return null;

  try {
    const u = new URL(urlStr);
    const cont = u.searchParams.get("continue");
    if (cont && /^https?:\/\//i.test(cont)) {
      const fromCont = extractCoordsFromMapsUrl(cont);
      if (fromCont) return fromCont;
    }

    const decodedFull = (() => {
      try {
        return decodeURIComponent(urlStr);
      } catch {
        return urlStr;
      }
    })();

    const pin8 = decodedFull.match(/!8m2!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/);
    if (pin8) {
      const lat = Number(pin8[1]);
      const lng = Number(pin8[2]);
      if (isValidLatLng(lat, lng)) {
        return { lat, lng, autoLabel: extractPlaceNameFromUrl(urlStr) };
      }
    }

    const pin34All = [...decodedFull.matchAll(/!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/g)];
    if (pin34All.length > 0) {
      const last = pin34All[pin34All.length - 1];
      const lat = Number(last[1]);
      const lng = Number(last[2]);
      if (isValidLatLng(lat, lng)) {
        return { lat, lng, autoLabel: extractPlaceNameFromUrl(urlStr) };
      }
    }

    for (const key of ["q", "query", "ll", "center", "destination", "daddr", "sll"]) {
      const val = u.searchParams.get(key);
      if (!val) continue;
      const m = val.match(/(-?\d{1,2}\.\d{2,})\s*[,;\s]\s*(-?\d{1,3}\.\d{2,})/);
      if (m) {
        const lat = Number(m[1]);
        const lng = Number(m[2]);
        if (isValidLatLng(lat, lng)) {
          return { lat, lng, autoLabel: extractPlaceNameFromUrl(urlStr) };
        }
      }
    }

    const pathDec = (() => {
      try {
        return decodeURIComponent(u.pathname);
      } catch {
        return u.pathname;
      }
    })();
    const pathMatch = pathDec.match(/\/(?:search|place)\/(-?\d{1,2}\.\d{2,})\s*[,+\s]+\s*(-?\d{1,3}\.\d{2,})/i);
    if (pathMatch) {
      const lat = Number(pathMatch[1]);
      const lng = Number(pathMatch[2]);
      if (isValidLatLng(lat, lng)) {
        return { lat, lng, autoLabel: "" };
      }
    }

    const atMatch = decodedFull.match(/@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/);
    if (atMatch) {
      const lat = Number(atMatch[1]);
      const lng = Number(atMatch[2]);
      if (isValidLatLng(lat, lng)) {
        return { lat, lng, autoLabel: extractPlaceNameFromUrl(urlStr) };
      }
    }
  } catch {
    // ignore
  }

  return null;
}

function extractCoordsFromHtml(html) {
  if (!html) return null;
  const snippet = html.slice(0, 200000);

  let autoLabel = "";
  const titleMatch =
    snippet.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    snippet.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
  if (titleMatch && titleMatch[1]) {
    autoLabel = cleanPlaceLabel(
      titleMatch[1]
        .replace(/&amp;/g, "&")
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"')
    );
  }

  const pinMatch =
    snippet.match(/!8m2!3d(-?\d{1,2}\.\d{3,})!4d(-?\d{1,3}\.\d{3,})/) ||
    snippet.match(/!3d(-?\d{1,2}\.\d{3,})!4d(-?\d{1,3}\.\d{3,})/);
  if (pinMatch) {
    const lat = Number(pinMatch[1]);
    const lng = Number(pinMatch[2]);
    if (isValidLatLng(lat, lng)) return { lat, lng, autoLabel };
  }

  const centerMatch = snippet.match(/center=(-?\d{1,2}\.\d{3,})(?:%2C|,)(-?\d{1,3}\.\d{3,})/i);
  if (centerMatch) {
    const lat = Number(centerMatch[1]);
    const lng = Number(centerMatch[2]);
    if (isValidLatLng(lat, lng)) return { lat, lng, autoLabel };
  }

  const stateMatch = snippet.match(/\[null,null,(-?\d{1,2}\.\d{4,}),(-?\d{1,3}\.\d{4,})\]/);
  if (stateMatch) {
    const lat = Number(stateMatch[1]);
    const lng = Number(stateMatch[2]);
    if (isValidLatLng(lat, lng)) return { lat, lng, autoLabel };
  }

  const atMatch = snippet.match(/google\.[^"'\s]+\/maps[^"'\s]*@(-?\d{1,2}\.\d{3,}),(-?\d{1,3}\.\d{3,})/i);
  if (atMatch) {
    const lat = Number(atMatch[1]);
    const lng = Number(atMatch[2]);
    if (isValidLatLng(lat, lng)) return { lat, lng, autoLabel };
  }

  return null;
}

async function resolveGoogleMapsUrl(startUrl) {
  if (!isAllowedGoogleMapsUrl(startUrl)) return null;

  const direct = extractCoordsFromMapsUrl(startUrl);
  if (direct) return direct;

  let currentUrl = startUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    for (let hop = 0; hop < 6; hop += 1) {
      if (!isAllowedGoogleMapsUrl(currentUrl)) break;

      const resp = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7"
        }
      });

      const location = resp.headers.get("location");
      if (location && resp.status >= 300 && resp.status < 400) {
        const nextUrl = new URL(location, currentUrl).toString();
        const found = extractCoordsFromMapsUrl(nextUrl);
        if (found) return found;
        currentUrl = nextUrl;
        continue;
      }

      if (resp.ok) {
        const html = await resp.text();
        const metaRefresh = html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+url=([^"'>\s]+)/i);
        if (metaRefresh && metaRefresh[1]) {
          const nextUrl = new URL(metaRefresh[1].replace(/&amp;/g, "&"), currentUrl).toString();
          const found = extractCoordsFromMapsUrl(nextUrl);
          if (found) return found;
          if (nextUrl !== currentUrl) {
            currentUrl = nextUrl;
            continue;
          }
        }
        const fromHtml = extractCoordsFromHtml(html);
        if (fromHtml) return fromHtml;
      }

      break;
    }
  } catch (err) {
    console.error("resolveGoogleMapsUrl error:", err?.message || err);
  } finally {
    clearTimeout(timer);
  }

  return null;
}

function parseRawCoordsAndLabel(input) {
  const cleaned = String(input || "").trim();
  if (!cleaned) return null;

  const coordRegex = /(-?\d{1,2}\.\d{2,})\s*[,;\s]\s*(-?\d{1,3}\.\d{2,})/;
  const match = cleaned.match(coordRegex);
  if (!match) return null;

  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (!isValidLatLng(lat, lng)) return null;

  let remainder = cleaned
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(match[0], " ")
    .replace(/[()[\]|]/g, " ")
    .replace(/^[\s,\-:]+|[\s,\-:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return { lat, lng, label: remainder.slice(0, 60) };
}

async function resolveCoordsAndLabel(input) {
  const cleaned = String(input || "").trim();
  if (!cleaned) return null;

  const urlMatch = cleaned.match(/https?:\/\/\S+/i);
  if (urlMatch) {
    const rawUrl = urlMatch[0].replace(/[),.]+$/, "");
    if (isAllowedGoogleMapsUrl(rawUrl)) {
      const resolved = await resolveGoogleMapsUrl(rawUrl);
      if (resolved) {
        const nonEmptyLines = cleaned
          .replace(urlMatch[0], " ")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const userText = (nonEmptyLines[0] || "")
          .replace(/[()[\]|]/g, " ")
          .replace(/^[\s,\-:]+|[\s,\-:]+$/g, "")
          .replace(/\s+/g, " ")
          .trim();

        const label = (userText || resolved.autoLabel || "").slice(0, 60);
        return { lat: resolved.lat, lng: resolved.lng, label };
      }
    }
  }

  return parseRawCoordsAndLabel(cleaned);
}

function parseProfileInput(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;

  if (raw.includes("|")) {
    const parts = raw.split("|").map((s) => s.trim());
    return {
      name: (parts[0] || "").slice(0, 50),
      bib: (parts[1] || "").replace(/^#/, "").slice(0, 20),
      category: (parts[2] || "").slice(0, 30)
    };
  }

  const bibMatch = raw.match(/#([A-Za-z0-9-]+)/);
  if (bibMatch) {
    const bib = bibMatch[1].slice(0, 20);
    const before = raw.slice(0, bibMatch.index).trim();
    const after = raw.slice(bibMatch.index + bibMatch[0].length).trim();
    return {
      name: (before || raw).slice(0, 50),
      bib,
      category: after.slice(0, 30)
    };
  }

  return {
    name: raw.slice(0, 50),
    bib: null,
    category: null
  };
}

function extractUrlAndNote(input) {
  const raw = String(input || "").trim();
  const match = raw.match(/https?:\/\/\S+/i);
  if (!match) return null;
  const url = match[0].replace(/[),.]+$/, "");
  const note = raw.replace(match[0], "").trim().slice(0, 350);
  return { url, note };
}

async function tgCall(method, payload) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    return await res.json();
  } catch (err) {
    console.error(`Telegram ${method} error:`, err);
    return null;
  }
}

async function sendMessage(chatId, text, replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgCall("sendMessage", payload);
}

async function sendPhoto(chatId, photoFileId, caption = "", replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    photo: photoFileId,
    caption: caption.slice(0, 1000),
    parse_mode: "HTML"
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgCall("sendPhoto", payload);
}

async function answerCallback(callbackQueryId, text = "", showAlert = false) {
  if (!callbackQueryId) return;
  return tgCall("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    text: text.slice(0, 195),
    show_alert: showAlert
  });
}

async function downloadTelegramFileBuffer(fileId) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !fileId) throw new Error("Token bot atau file_id tidak tersedia.");

  const metaRes = await fetch(
    `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`
  );
  const metaJson = await metaRes.json();
  if (!metaJson?.ok || !metaJson?.result?.file_path) {
    throw new Error("File tidak ditemukan di server Telegram.");
  }

  const fileSize = Number(metaJson.result.file_size || 0);
  if (fileSize > 16 * 1024 * 1024) {
    throw new Error("Ukuran file terlalu besar (maksimal 16 MB).");
  }

  const fileRes = await fetch(
    `https://api.telegram.org/file/bot${token}/${metaJson.result.file_path}`
  );
  if (!fileRes.ok) {
    throw new Error("Gagal mengunduh file dari Telegram.");
  }

  return Buffer.from(await fileRes.arrayBuffer());
}

function parseManualTimeToSec(str) {
  const s = String(str || "").trim();
  if (!s) return null;
  const parts = s.split(":").map((p) => Number(p.trim()));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 3) return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
  if (parts.length === 2) return Math.round(parts[0] * 60 + parts[1]);
  return null;
}

function parseManualOverlayInput(text, defaultDistKm = 0) {
  const raw = String(text || "").trim();
  if (!raw) return null;

  // Format 1: "5.02 | 00:28:15" atau "5,02 | 28:15"
  if (raw.includes("|")) {
    const parts = raw.split("|").map((p) => p.trim());
    const distNum = Number(parts[0].replace(/km/gi, "").replace(",", ".").trim());
    const timeSec = parseManualTimeToSec(parts[1]);
    if (!Number.isFinite(distNum) || distNum <= 0 || !timeSec || timeSec <= 0) return null;
    return { distKmNum: distNum, timeSec };
  }

  // Format 2: hanya waktu saja "00:28:15" atau "28:15" (jarak pakai dari GPX/FIT terakhir)
  if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(raw)) {
    const timeSec = parseManualTimeToSec(raw);
    if (!timeSec || timeSec <= 0 || !(defaultDistKm > 0)) return null;
    return { distKmNum: defaultDistKm, timeSec };
  }

  // Format 3: spasi "5.02 00:28:15" atau "5.02km 28:15"
  const m = raw.match(/^(\d+(?:[.,]\d+)?)\s*(?:km)?[\s,\-]+(\d{1,2}:\d{2}(?::\d{2})?)$/i);
  if (m) {
    const distNum = Number(m[1].replace(",", "."));
    const timeSec = parseManualTimeToSec(m[2]);
    if (Number.isFinite(distNum) && distNum > 0 && timeSec && timeSec > 0) {
      return { distKmNum: distNum, timeSec };
    }
  }

  return null;
}

async function sendDirectOverlayPng(chatId, role, profileObj, distKmNum, timeSec, modeLabel, sourceLabel, defaultName) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const distKm = (Number(distKmNum) || 0).toFixed(2);
  const cleanSec = Math.max(0, Math.round(Number(timeSec) || 0));
  const timeStr = formatSecondsHMS(cleanSec);
  const paceSec = distKmNum >= 0.05 && cleanSec > 0 ? cleanSec / distKmNum : 0;
  const paceDisplay = formatOverlayPace(paceSec);

  const displayName = profileObj?.name || defaultName || (role === "videographer" ? "VIDEOGRAPHER" : "RUNNER");
  const bib = role === "videographer" ? "" : profileObj?.bib || "";
  const community = role === "videographer" ? "" : profileObj?.community || "";

  const pngBuffer = await generateRunOverlayPng({
    name: displayName,
    bib,
    community,
    distanceKm: distKm,
    movingTime: timeStr,
    avgPace: paceDisplay
  });

  const safeSlug = String(displayName)
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 28) || "Runner";

  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append(
    "caption",
    [
      `✅ <b>Overlay PNG Berhasil Dikoreksi (${escapeHtml(sourceLabel)})!</b>`,
      `📏 Jarak: <b>${distKm} km</b>`,
      `⏱️ Time (${escapeHtml(modeLabel)}): <b>${timeStr}</b>`,
      `⚡ Avg Pace: <b>${paceDisplay}</b>`,
      "",
      "File PNG transparan siap langsung tempel ke foto/video kamu di CapCut atau IG Story!"
    ].join("\n")
  );
  form.append("parse_mode", "HTML");
  form.append(
    "document",
    new Blob([pngBuffer], { type: "image/png" }),
    `WansRunTracker_Corrected_${safeSlug}.png`
  );

  const resp = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
    method: "POST",
    body: form
  });
  const json = await resp.json().catch(() => null);
  return Boolean(json?.ok);
}

async function sendCorrectedOverlayFromActivity(chatId, role, profileObj, parsed, defaultName) {
  const distKmNum = (Number(parsed.totalDistanceM) || 0) / 1000;
  const distKmStr = distKmNum.toFixed(2);
  const actSec = Math.round(Number(parsed.activityTimeSec || parsed.timeSec || 0));
  const movSec = Math.round(Number(parsed.movingTimeSec || parsed.timeSec || 0));
  const elpSec = Math.round(Number(parsed.elapsedTimeSec || actSec || 0));
  const chosenSec = Math.round(Number(parsed.timeSec || actSec || 0));
  const modeLabel = parsed.timeMode === "moving" ? "Moving Time" : "Activity Time";

  const ok = await sendDirectOverlayPng(
    chatId,
    role,
    profileObj,
    distKmNum,
    chosenSec,
    modeLabel,
    parsed.format.toUpperCase(),
    defaultName
  );

  // Kirim opsi cepat 1-klik ganti mode durasi (Activity / Moving / Elapsed) atau input manual
  const kb = [];
  if (actSec > 0 && Math.abs(actSec - chosenSec) >= 2) {
    kb.push([
      {
        text: `⏱️ Pakai Activity Time (${formatSecondsHMS(actSec)})`,
        callback_data: `ov_pick|${distKmStr}|${actSec}|act`
      }
    ]);
  }
  if (movSec > 0 && Math.abs(movSec - chosenSec) >= 2) {
    kb.push([
      {
        text: `🏃 Pakai Moving Time (${formatSecondsHMS(movSec)})`,
        callback_data: `ov_pick|${distKmStr}|${movSec}|mov`
      }
    ]);
  }
  if (elpSec > 0 && Math.abs(elpSec - chosenSec) >= 5 && Math.abs(elpSec - actSec) >= 5) {
    kb.push([
      {
        text: `🕒 Pakai Elapsed Time (${formatSecondsHMS(elpSec)})`,
        callback_data: `ov_pick|${distKmStr}|${elpSec}|elp`
      }
    ]);
  }
  kb.push([
    {
      text: "✏️ Input Manual Jarak / Time dari Jam",
      callback_data: `ov_manual|${distKmStr}`
    }
  ]);

  const noteLines = [
    `<b>📊 Ringkasan File ${parsed.format.toUpperCase()}</b>`,
    `• <b>Jarak:</b> ${distKmStr} km`,
    `• <b>Activity Time (Jam):</b> ${formatSecondsHMS(actSec)}`,
    `• <b>Moving Time:</b> ${formatSecondsHMS(movSec)}`,
    `• <b>Elapsed Time:</b> ${formatSecondsHMS(elpSec)}`,
    "",
    "Jika angka di aplikasi sportwatch kamu sedikit berbeda, langsung pilih mode waktu lain atau ketuk <b>Input Manual</b> di bawah:"
  ];

  await sendMessage(chatId, noteLines.join("\n"), { inline_keyboard: kb });
  return ok;
}

async function saveEventRouteFromParsed(supabase, telegramId, parsed, customName = "") {
  if (!parsed?.points || parsed.points.length < 2) {
    throw new Error("File tidak berisi jalur koordinat GPS yang bisa ditampilkan di peta.");
  }

  const routeName = (customName || parsed.name || "Rute Lari").slice(0, 64);
  const { data, error } = await supabase
    .from("event_routes")
    .insert({
      telegram_id: telegramId,
      name: routeName,
      distance_m: parsed.totalDistanceM || 0,
      points: parsed.points,
      km_markers: parsed.kmMarkers || [],
      is_active: true
    })
    .select()
    .maybeSingle();

  if (error) throw error;
  return data;
}

function isRunnerProfileReady(profile) {
  if (!profile) return false;
  return Boolean(
    profile.profile_completed ||
      profile.bib ||
      profile.community ||
      profile.outfit_desc ||
      profile.outfit_photo_id ||
      profile.gender
  );
}

// Menu Pelari: tombol Stop Tracking HANYA muncul saat isTracking = true!
// Saat tracking aktif atau profil sudah lengkap, tombol buka website langsung menuju Info Videografer tanpa melewati landing page.
function hasResumableSnapshot(profile) {
  const snap = profile?.last_run_snapshot;
  if (!snap || typeof snap !== "object") return false;
  if (snap.run_date && snap.run_date !== getWibDateStr()) return false;
  return Number(snap.total_distance_m || 0) > 0 || Number(snap.elapsed_sec || 0) >= 10;
}

function getRunnerMenu(profile, activeRunnerOrBool, baseUrl, telegramId) {
  const keyboard = [];
  const activeRunner =
    activeRunnerOrBool && typeof activeRunnerOrBool === "object" ? activeRunnerOrBool : null;
  const isLiveTracking = activeRunner
    ? Boolean(activeRunner.is_active && activeRunner.lat != null && activeRunner.lng != null)
    : Boolean(activeRunnerOrBool);
  const isPaused = Boolean(activeRunner?.is_paused);

  if (isLiveTracking) {
    keyboard.push([
      {
        text: "🌐 Cek Posisi & Info Videografer (Live Web)",
        url: `${baseUrl}/?mode=runner&uid=${telegramId}&rt=${encodeURIComponent(makeRunnerToken(telegramId))}&open=vg`
      }
    ]);
    keyboard.push([
      isPaused
        ? { text: "▶️ Lanjutkan Tracking", callback_data: "runner_resume" }
        : { text: "⏸️ Pause Tracking", callback_data: "runner_pause" },
      { text: "🛑 Stop & Selesai", callback_data: "runner_stop" }
    ]);
    keyboard.push([
      { text: "📝 Ubah Nama, BIB & Komunitas", callback_data: "runner_profile_menu" },
      { text: "👕 Update Outfit", callback_data: "runner_set_outfit" }
    ]);
    keyboard.push([{ text: "🎥 Info Videografer di Chat", callback_data: "view_videographer" }]);
  } else {
    if (hasResumableSnapshot(profile)) {
      const snapKm = ((Number(profile.last_run_snapshot.total_distance_m) || 0) / 1000).toFixed(2);
      keyboard.push([
        { text: `▶️ Lanjutkan Lari Sebelumnya (${snapKm} km)`, callback_data: "runner_continue_last" }
      ]);
    }
    keyboard.push([{ text: "📝 Nama, No BIB, Kategori & Komunitas", callback_data: "runner_profile_menu" }]);
    keyboard.push([{ text: "👕 Foto/Ciri Outfit & Gender", callback_data: "runner_set_outfit" }]);
    keyboard.push([{ text: "📍 Mulai Live Location", callback_data: "runner_live_guide" }]);
    keyboard.push([
      { text: "🎥 Info Videografer", callback_data: "view_videographer" },
      { text: "📂 Koreksi Overlay (GPX/FIT)", callback_data: "correct_overlay_gpx" }
    ]);

    keyboard.push([
      {
        text: "📸 Ketemu Videografer? Cek Daily & Video BIB",
        url: `${baseUrl}/?open=gallery&uid=${telegramId}&rt=${encodeURIComponent(makeRunnerToken(telegramId))}`
      }
    ]);

    const hasWebPin = Boolean(profile?.last_run_snapshot?.web_pin && /^\d{6}$/.test(String(profile.last_run_snapshot.web_pin)));
    keyboard.push([
      {
        text: hasWebPin ? "🔐 Ubah PIN Login Web (Sudah Aktif)" : "🔐 Atur PIN Login Web (6 Digit)",
        callback_data: "runner_set_pin"
      }
    ]);

    if (isRunnerProfileReady(profile)) {
      keyboard.push([
        {
          text: "🌐 Buka Web Tracking (Info Videografer)",
          url: `${baseUrl}/?mode=runner&uid=${telegramId}&rt=${encodeURIComponent(makeRunnerToken(telegramId))}&open=vg`
        }
      ]);
    }
  }

  return { inline_keyboard: keyboard };
}

function getRunnerProfileSubmenu() {
  return {
    inline_keyboard: [
      [{ text: "✏️ Isi Nama, No BIB & Kategori", callback_data: "runner_set_name_bib" }],
      [{ text: "🤝 Pilih / Isi Komunitas", callback_data: "runner_set_community" }],
      [{ text: "🔐 Atur / Ubah PIN Login Web (6 Digit)", callback_data: "runner_set_pin" }],
      [{ text: "⬅️ Kembali ke Menu Pelari", callback_data: "menu_runner" }]
    ]
  };
}

function getVideographerStandbyMenu(isStandby) {
  return {
    inline_keyboard: [
      [
        {
          text: isStandby ? "✅ Standby ON (Aktif)" : "🟢 Aktifkan Standby (ON)",
          callback_data: "vg_standby_on"
        },
        {
          text: !isStandby ? "✅ Standby OFF" : "⚪ Matikan Standby (OFF)",
          callback_data: "vg_standby_off"
        }
      ],
      [{ text: "⬅️ Kembali ke Menu Videografer", callback_data: "menu_videografer" }]
    ]
  };
}

function getVideographerMenu(vg, authRow, spotCount, baseUrl) {
  const standbyLabel = vg?.is_standby ? "⚡ Standby: 🟢 ON" : "⚡ Standby: ⚪ OFF";
  const keyboard = [];

  if (vg?.is_live) {
    keyboard.push([
      vg.is_paused
        ? { text: "▶️ Lanjutkan Live", callback_data: "vg_resume_live" }
        : { text: "⏸️ Pause Live", callback_data: "vg_pause_live" },
      { text: "🛑 Stop Live & Overlay", callback_data: "vg_stop_live" }
    ]);
    keyboard.push([
      { text: standbyLabel, callback_data: "vg_standby_menu" },
      { text: "🗺️ Rute GPX / FIT", callback_data: "vg_routes_menu" }
    ]);
  } else {
    if (hasResumableSnapshot(vg)) {
      const snapKm = ((Number(vg.last_run_snapshot.total_distance_m) || 0) / 1000).toFixed(2);
      keyboard.push([
        { text: `▶️ Lanjutkan Live Sebelumnya (${snapKm} km)`, callback_data: "vg_continue_last" }
      ]);
    }
    keyboard.push([
      { text: standbyLabel, callback_data: "vg_standby_menu" },
      { text: "📡 Live Tracking", callback_data: "vg_live_guide" }
    ]);
    keyboard.push([
      { text: "🗺️ Rute GPX / FIT", callback_data: "vg_routes_menu" },
      { text: "📂 Koreksi Overlay", callback_data: "correct_overlay_gpx" }
    ]);
  }

  keyboard.push([
    { text: "📍 Tambah Stay (/stay)", callback_data: "vg_add_spot" },
    { text: "📋 Kelola Stay", callback_data: "vg_list_spots" }
  ]);
  keyboard.push([
    { text: "📝 Ubah Nama", callback_data: "vg_set_name" },
    { text: "👕 Outfit & Foto", callback_data: "vg_set_outfit" }
  ]);
  keyboard.push([
    { text: "📸 Share Google Foto", callback_data: "vg_share_preview" },
    { text: "🔐 Ubah PIN 6 Digit", callback_data: "vg_set_pin" }
  ]);

  // Tombol langsung buka Website Videografer TANPA LOGIN (pakai access_token rahasia)
  if (authRow?.access_token) {
    keyboard.push([
      {
        text: "🌐 Buka Web Videografer (Langsung Tanpa Login)",
        url: `${baseUrl}/?mode=vg&token=${encodeURIComponent(authRow.access_token)}`
      }
    ]);
  }

  keyboard.push([
    { text: "👁️ Cek Info", callback_data: "view_videographer" },
    { text: "🏃 Mode Pelari", callback_data: "menu_runner" }
  ]);

  return { inline_keyboard: keyboard };
}

function getGenderKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "👨 Laki-laki", callback_data: "runner_gender_Laki-laki" },
        { text: "👩 Perempuan", callback_data: "runner_gender_Perempuan" }
      ],
      [{ text: "⬅️ Menu Utama", callback_data: "menu_runner" }]
    ]
  };
}

function getDefaultName(from) {
  return (
    [from?.first_name, from?.last_name].filter(Boolean).join(" ").trim() ||
    from?.username ||
    `User ${String(from?.id || "").slice(-4)}`
  );
}

// =========================================================================
// DB HELPERS
// =========================================================================
async function getSession(supabase, telegramId) {
  const { data, error } = await supabase
    .from("user_sessions")
    .select("*")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  if (error) {
    console.error("getSession error:", error);
    return { telegram_id: telegramId, role: "runner", bot_state: "" };
  }
  return data || { telegram_id: telegramId, role: "runner", bot_state: "" };
}

async function setSession(supabase, telegramId, role, botState = "") {
  const { error } = await supabase.from("user_sessions").upsert(
    {
      telegram_id: telegramId,
      role,
      bot_state: botState,
      updated_at: new Date().toISOString()
    },
    { onConflict: "telegram_id" }
  );
  if (error) console.error("setSession error:", error);
  return error;
}

async function getRunnerProfile(supabase, telegramId) {
  const { data } = await supabase
    .from("runner_profiles")
    .select("*")
    .eq("telegram_id", telegramId)
    .maybeSingle();
  return data || null;
}

async function getActiveRunner(supabase, telegramId) {
  const { data } = await supabase
    .from("runners")
    .select("*")
    .eq("telegram_id", telegramId)
    .maybeSingle();
  return data || null;
}

// Perbarui timestamp titik terakhir saat resume agar jeda pause tidak terhitung ganda oleh detektor idle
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
      await supabase
        .from(tableName)
        .update({ recorded_at: nowIso })
        .eq("id", latest.id);
    }
  } catch (err) {
    console.error(`touchLastTrackPoint [${tableName}] error:`, err);
  }
}

// Hitung waktu kedaluwarsa Live Location dengan aman untuk Android & iPhone (termasuk opsi "Until I turn it off")
function computeLiveExpiresIso(msg, nowMs) {
  const livePeriodSec = Number(msg?.location?.live_period || 0);
  if (!Number.isFinite(livePeriodSec) || livePeriodSec <= 0) return null;
  // Telegram "Until I turn it off" mengirim 0x7FFFFFFF (2147483647 dtk) -> tidak kedaluwarsa
  if (livePeriodSec >= 2000000000) return null;
  const baseMs =
    msg?.date && Number.isFinite(Number(msg.date)) && Number(msg.date) > 1600000000
      ? Number(msg.date) * 1000
      : nowMs;
  return new Date(Math.max(nowMs, baseMs) + livePeriodSec * 1000).toISOString();
}

async function upsertRunnerProfile(supabase, telegramId, defaultName, patch = {}) {
  const existingProfile = await getRunnerProfile(supabase, telegramId);
  const nowIso = new Date().toISOString();

  const nextSnapshot =
    patch.last_run_snapshot !== undefined
      ? patch.last_run_snapshot
      : existingProfile?.last_run_snapshot !== undefined
        ? existingProfile.last_run_snapshot
        : undefined;

  const fullRow = {
    telegram_id: telegramId,
    name: patch.name !== undefined ? patch.name : existingProfile?.name || defaultName,
    bib: patch.bib !== undefined ? patch.bib : existingProfile?.bib || "",
    category: patch.category !== undefined ? patch.category : existingProfile?.category || "",
    community: patch.community !== undefined ? patch.community : existingProfile?.community || "",
    gender: patch.gender !== undefined ? patch.gender : existingProfile?.gender || "",
    outfit_desc: patch.outfit_desc !== undefined ? patch.outfit_desc : existingProfile?.outfit_desc || "",
    outfit_photo_id:
      patch.outfit_photo_id !== undefined ? patch.outfit_photo_id : existingProfile?.outfit_photo_id || "",
    ...(nextSnapshot !== undefined ? { last_run_snapshot: nextSnapshot } : {}),
    profile_completed: true,
    updated_at: nowIso
  };

  const { data: savedProfile, error } = await supabase
    .from("runner_profiles")
    .upsert(fullRow, { onConflict: "telegram_id" })
    .select()
    .maybeSingle();

  if (error) return { profile: null, activeRunner: null, error };

  let activeRunner = await getActiveRunner(supabase, telegramId);
  if (activeRunner) {
    const { data: updRunner } = await supabase
      .from("runners")
      .update({
        name: fullRow.name,
        bib: fullRow.bib,
        category: fullRow.category,
        community: fullRow.community,
        gender: fullRow.gender,
        outfit_desc: fullRow.outfit_desc,
        outfit_photo_id: fullRow.outfit_photo_id
      })
      .eq("telegram_id", telegramId)
      .select()
      .maybeSingle();
    activeRunner = updRunner || activeRunner;
  } else {
    // Munculkan langsung di List Pelari meskipun belum mulai Live Location
    const { data: insRunner } = await supabase
      .from("runners")
      .insert({
        telegram_id: telegramId,
        name: fullRow.name,
        bib: fullRow.bib,
        category: fullRow.category,
        community: fullRow.community,
        gender: fullRow.gender,
        outfit_desc: fullRow.outfit_desc,
        outfit_photo_id: fullRow.outfit_photo_id,
        is_active: true,
        is_paused: false,
        lat: null,
        lng: null,
        updated_at: nowIso
      })
      .select()
      .maybeSingle();
    activeRunner = insRunner || null;
  }

  return { profile: savedProfile || fullRow, activeRunner, error: null };
}

// Pastikan pelari langsung terdaftar & muncul di List Pelari website begitu tekan /start
async function ensureRunnerInList(supabase, telegramId, defaultName) {
  const [existingProfile, existingRunner] = await Promise.all([
    getRunnerProfile(supabase, telegramId),
    getActiveRunner(supabase, telegramId)
  ]);

  if (existingRunner) {
    return { profile: existingProfile, activeRunner: existingRunner };
  }

  const nowIso = new Date().toISOString();
  const baseName = existingProfile?.name || defaultName;

  const { data: inserted } = await supabase
    .from("runners")
    .insert({
      telegram_id: telegramId,
      name: baseName,
      bib: existingProfile?.bib || "",
      category: existingProfile?.category || "",
      community: existingProfile?.community || "",
      gender: existingProfile?.gender || "",
      outfit_desc: existingProfile?.outfit_desc || "",
      outfit_photo_id: existingProfile?.outfit_photo_id || "",
      is_active: true,
      is_paused: false,
      lat: null,
      lng: null,
      updated_at: nowIso
    })
    .select()
    .maybeSingle();

  return { profile: existingProfile, activeRunner: inserted || null };
}

async function upsertVideographer(supabase, telegramId, defaultName, patch = {}) {
  const { data: existing, error: selErr } = await supabase
    .from("videographers")
    .select("*")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  if (selErr) return { data: null, error: selErr };

  const nowIso = new Date().toISOString();
  if (existing) {
    const { data, error } = await supabase
      .from("videographers")
      .update({ ...patch, updated_at: nowIso })
      .eq("telegram_id", telegramId)
      .select()
      .maybeSingle();
    return { data, error };
  }

  const { data, error } = await supabase
    .from("videographers")
    .insert({
      telegram_id: telegramId,
      name: patch.name || defaultName,
      is_standby: false,
      ...patch,
      updated_at: nowIso
    })
    .select()
    .maybeSingle();
  return { data, error };
}

async function ensureVideographerAuth(supabase, telegramId) {
  const { data: existing, error: selErr } = await supabase
    .from("videographer_auth")
    .select("*")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  if (selErr) return { auth: null, error: selErr };
  if (existing) return { auth: existing, error: null };

  const newToken = generateAccessToken();
  const { data: inserted, error: insErr } = await supabase
    .from("videographer_auth")
    .insert({
      telegram_id: telegramId,
      login_pin: null,
      access_token: newToken,
      updated_at: new Date().toISOString()
    })
    .select()
    .maybeSingle();

  return { auth: inserted || null, error: insErr };
}

async function notifyDbError(chatId, action, error) {
  console.error(`DB Error [${action}]:`, error);
  await sendMessage(
    chatId,
    `⚠️ <b>Gagal menyimpan (${escapeHtml(action)}).</b>\nDetail: <code>${escapeHtml(error?.message || "Unknown DB error")}</code>\n\nPastikan kode SQL v5 di Supabase sudah dijalankan.`
  );
}

// =========================================================================
// MENU SENDERS
// =========================================================================
async function sendRunnerWelcome(supabase, chatId, telegramId, baseUrl) {
  const [profile, activeRunner] = await Promise.all([
    getRunnerProfile(supabase, telegramId),
    getActiveRunner(supabase, telegramId)
  ]);

  const isLiveTracking = Boolean(activeRunner && activeRunner.is_active && activeRunner.lat != null && activeRunner.lng != null);
  const isPaused = Boolean(activeRunner?.is_paused);
  const p = profile || activeRunner;
  const profileLines = [];

  if (p) {
    profileLines.push(`• <b>Nama:</b> ${escapeHtml(p.name || "-")}`);
    if (p.bib) profileLines.push(`• <b>No BIB:</b> #${escapeHtml(p.bib)}`);
    if (p.category) profileLines.push(`• <b>Kategori:</b> ${escapeHtml(p.category)}`);
    if (p.community) profileLines.push(`• <b>Komunitas:</b> ${escapeHtml(p.community)}`);
    if (p.gender) profileLines.push(`• <b>Gender:</b> ${escapeHtml(p.gender)}`);
    if (p.outfit_desc) profileLines.push(`• <b>Outfit:</b> ${escapeHtml(p.outfit_desc)}`);
    if (p.outfit_photo_id) profileLines.push(`• <b>Foto Outfit:</b> ✅ Sudah terunggah`);
    const webPinSet = Boolean(profile?.last_run_snapshot?.web_pin && /^\d{6}$/.test(String(profile.last_run_snapshot.web_pin)));
    profileLines.push(`• <b>PIN Login Web:</b> ${webPinSet ? "✅ Sudah diatur (6 digit)" : "Belum diatur"}`);
  }

  const readyHint =
    !isRunnerProfileReady(profile) && !isLiveTracking
      ? "\n<i>💡 Lengkapi profil dulu (nama/BIB/komunitas atau outfit) untuk memunculkan tombol buka Web Tracking.</i>"
      : "";

  const statusLine = isLiveTracking
    ? isPaused
      ? "⏸️ <b>Status: Tracking Sedang Di-Pause</b>"
      : "🟢 <b>Status: Sedang Live Tracking</b>"
    : "Lengkapi profil agar tim <b>@wans_visual</b> mudah mengenalimu di rute, lalu aktifkan Live Location.";

  const text = [
    "<b>🏃 Wans Run Tracker — Menu Pelari</b>",
    statusLine,
    "",
    "🔒 <b>Privasi Aman:</b> Live location kamu <b>hanya bisa dilihat oleh videografer (@wans_visual) dan teman di komunitas yang sama</b>, serta otomatis terhapus saat tracking berhenti atau tidak aktif lebih dari 1 jam. Jadi tidak perlu khawatir!",
    ...(profileLines.length ? ["", "<b>Profil kamu saat ini:</b>", ...profileLines] : []),
    readyHint,
    "",
    "Pilih tombol di bawah ini:"
  ].join("\n");

  await sendMessage(chatId, text, getRunnerMenu(profile, activeRunner, baseUrl, telegramId));
}

async function promptVideographerPinSetup(supabase, chatId, telegramId, isInitialRegistration = true) {
  await setSession(supabase, telegramId, "videographer", "awaiting_vg_pin");
  const lines = isInitialRegistration
    ? [
        "<b>🔐 Pendaftaran Videografer — Tentukan PIN 6 Digit</b>",
        "",
        "Sebelum masuk ke menu videografer, silakan tentukan <b>6 digit angka PIN</b> kamu terlebih dahulu.",
        "PIN ini nantinya digunakan untuk <b>login Videografer</b> saat membuka domain website secara langsung.",
        "",
        "Ketik <b>6 angka</b> sekarang (contoh: <code>270603</code>):"
      ]
    : [
        "<b>🔐 Ubah PIN Login Videografer (6 Digit)</b>",
        "",
        "Ketik <b>6 digit angka PIN baru</b> kamu sekarang (contoh: <code>270603</code>):"
      ];

  await sendMessage(
    chatId,
    lines.join("\n"),
    isInitialRegistration
      ? { inline_keyboard: [[{ text: "🏃 Batal / Mode Pelari", callback_data: "menu_runner" }]] }
      : { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_videografer" }]] }
  );
}

async function sendVideographerWelcome(supabase, chatId, vg, baseUrl) {
  const [{ auth, error: authErr }, { data: spots }, { data: routes }] = await Promise.all([
    ensureVideographerAuth(supabase, vg.telegram_id),
    supabase.from("videographer_spots").select("*").eq("telegram_id", vg.telegram_id).order("id", { ascending: true }),
    supabase.from("event_routes").select("id").eq("is_active", true)
  ]);

  if (authErr) {
    await notifyDbError(chatId, "memeriksa registrasi PIN videografer", authErr);
    return;
  }

  if (!auth?.login_pin) {
    await promptVideographerPinSetup(supabase, chatId, vg.telegram_id, true);
    return;
  }

  const spotCount = spots?.length || 0;
  const routeCount = routes?.length || 0;
  const liveDistKm = ((Number(vg.total_distance_m) || 0) / 1000).toFixed(2);
  const liveStatusText = vg.is_live
    ? vg.is_paused
      ? `⏸️ PAUSE (${liveDistKm} km)`
      : `🟢 LIVE (${liveDistKm} km · ${formatPace(vg.avg_pace_sec)})`
    : "⚪ Tidak aktif";

  const text = [
    "<b>🎥 Mode Videografer Aktif</b>",
    "",
    `• <b>Nama:</b> ${escapeHtml(vg.name)}`,
    `• <b>Status Standby:</b> ${vg.is_standby ? "🟢 STANDBY ON" : "⚪ STANDBY OFF"}`,
    `• <b>Live Tracking:</b> ${liveStatusText}`,
    `• <b>PIN Login Web:</b> ✅ Sudah diatur (6 digit)`,
    `• <b>Ciri Outfit:</b> ${escapeHtml(vg.outfit_desc || "Belum diisi")}`,
    `• <b>Foto Outfit:</b> ${vg.outfit_photo_id ? "✅ Sudah terunggah" : "Belum ada"}`,
    `• <b>Titik Stay Aktif:</b> ${spotCount} lokasi`,
    `• <b>Rute GPX/FIT Aktif:</b> ${routeCount} rute`,
    "",
    "Gunakan tombol di bawah, ketik <code>/stay link_gmaps Nama Spot</code>, atau kirim file <b>.GPX / .FIT</b> langsung:"
  ].join("\n");

  await sendMessage(chatId, text, getVideographerMenu(vg, auth, spotCount, baseUrl));
}

async function sendVideographerInfoToUser(supabase, chatId, telegramId, currentRole, baseUrl) {
  const [{ data: vgs, error: vErr }, { data: spots, error: sErr }] = await Promise.all([
    supabase.from("videographers").select("*").order("updated_at", { ascending: false }),
    supabase.from("videographer_spots").select("*").order("id", { ascending: true })
  ]);

  if (vErr || sErr) {
    await notifyDbError(chatId, "membaca info videografer", vErr || sErr);
    return;
  }

  const isRunnerViewer = currentRole !== "videographer";
  const spotsByVg = new Map();
  for (const s of spots || []) {
    const key = String(s.telegram_id);
    if (!spotsByVg.has(key)) spotsByVg.set(key, []);
    spotsByVg.get(key).push(s);
  }

  const visibleEntries = [];
  for (const vg of vgs || []) {
    const vgSpots = spotsByVg.get(String(vg.telegram_id)) || [];
    const isLiveNow = Boolean(vg.is_live && vg.lat != null && vg.lng != null);
    const isInactiveNow = !vg.is_standby && !isLiveNow;
    const times = [vg.updated_at, vg.standby_updated_at, vg.live_updated_at]
      .map((t) => (t ? new Date(t).getTime() : 0))
      .filter((n) => Number.isFinite(n) && n > 0);
    const lastMs = times.length > 0 ? Math.max(...times) : 0;
    const inactiveSec = lastMs > 0 ? (Date.now() - lastMs) / 1000 : 9999;
    const hideVgInfo = isRunnerViewer && isInactiveNow && inactiveSec > 600;

    // Jika info VG disembunyikan dan tidak ada titik stay, lewati untuk pelari
    if (hideVgInfo && vgSpots.length === 0) continue;

    visibleEntries.push({ vg, vgSpots, isLiveNow, isInactiveNow, inactiveSec, hideVgInfo });
  }

  if (visibleEntries.length === 0) {
    await sendMessage(
      chatId,
      isRunnerViewer
        ? "ℹ️ Saat ini belum ada videografer yang sedang aktif atau titik stay yang terpasang."
        : "ℹ️ Info posisi dan ciri-ciri videografer belum ditambahkan."
    );
  } else {
    for (const entry of visibleEntries) {
      const { vg, vgSpots, isLiveNow, isInactiveNow, inactiveSec, hideVgInfo } = entry;

      if (hideVgInfo) {
        // Hanya tampilkan titik pin stay tanpa foto/ciri-ciri videografer
        const lines = [
          "<b>📍 Titik Stay Lokasi</b>",
          "<i>(Videografer sedang Standby OFF — foto & ciri-ciri disembunyikan sementara)</i>",
          ""
        ];
        vgSpots.forEach((sp, idx) => {
          const mapsUrl = `https://www.google.com/maps?q=${sp.lat},${sp.lng}`;
          lines.push(
            `${idx + 1}. <b>${escapeHtml(sp.label)}</b> — <a href="${mapsUrl}">Buka Google Maps</a>`
          );
        });
        await sendMessage(chatId, lines.join("\n"));
        continue;
      }

      const hiddenNotice =
        !isRunnerViewer && isInactiveNow && inactiveSec > 600
          ? " <i>(Info profil disembunyikan dari pelari &gt;10m; pin stay tetap tampil)</i>"
          : "";

      const lines = [
        `<b>🎥 Videografer: ${escapeHtml(vg.name)}</b>`,
        `⚡ <b>Status Standby:</b> ${vg.is_standby ? "🟢 STANDBY ON (Siap di lokasi)" : "⚪ STANDBY OFF"}${hiddenNotice}`,
        `👕 <b>Ciri Outfit:</b> ${escapeHtml(vg.outfit_desc || "Belum diisi")}`,
        ""
      ];

      if (isLiveNow) {
        const liveUrl = `https://www.google.com/maps?q=${vg.lat},${vg.lng}`;
        lines.push(`🟢 <b>LIVE Tracking Aktif:</b> <a href="${liveUrl}">Lihat Lokasi Realtime</a>`);
        lines.push("");
      }

      if (vgSpots.length > 0) {
        lines.push("<b>📍 Titik Stay Videografer:</b>");
        vgSpots.forEach((sp, idx) => {
          const mapsUrl = `https://www.google.com/maps?q=${sp.lat},${sp.lng}`;
          lines.push(
            `${idx + 1}. <b>${escapeHtml(sp.label)}</b> — <a href="${mapsUrl}">Buka Google Maps</a>`
          );
        });
      } else if (!isLiveNow) {
        lines.push("📍 <i>Belum ada titik stay atau live location yang aktif.</i>");
      }

      const msgText = lines.join("\n");
      if (vg.outfit_photo_id && msgText.length <= 950) {
        await sendPhoto(chatId, vg.outfit_photo_id, msgText);
      } else {
        if (vg.outfit_photo_id) {
          await sendPhoto(chatId, vg.outfit_photo_id, `📸 Foto Outfit Videografer: ${escapeHtml(vg.name)}`);
        }
        await sendMessage(chatId, msgText);
      }
    }
  }

  if (currentRole === "videographer") {
    const { data: myVg } = await supabase
      .from("videographers")
      .select("*")
      .eq("telegram_id", telegramId)
      .maybeSingle();
    if (myVg) {
      await sendVideographerWelcome(supabase, chatId, myVg, baseUrl);
      return;
    }
  }
  await sendRunnerWelcome(supabase, chatId, telegramId, baseUrl);
}

function buildSearchBibWebUrl(baseUrl, telegramId, bib = "") {
  const root = String(baseUrl || "https://wans-run-tracker.vercel.app").replace(/\/+$/, "");
  const cleanBib = String(bib || "").trim();
  const rt = makeRunnerToken(telegramId);
  return `${root}/?open=bib&uid=${telegramId}&rt=${encodeURIComponent(rt)}${cleanBib ? `&bib=${encodeURIComponent(cleanBib)}` : ""}`;
}

async function deliverPreviewLinkToRunner(chatId, linkRow, socialLinks = null, searchBibUrl = "") {
  const lines = [
    "<b>📸 Preview Foto & Video Sudah Siap!</b>",
    "",
    ...(linkRow.note ? [escapeHtml(linkRow.note), ""] : []),
    "Terima kasih sudah berlari dan bertemu tim <b>@wans_visual</b> hari ini! Silakan buka preview lewat tombol Google Foto atau cari langsung via No BIB di bawah:"
  ];

  const socialRows = buildTelegramSocialRows(socialLinks || {});
  const kb = [[{ text: "📸 Buka Preview Google Foto", url: linkRow.url }]];
  if (searchBibUrl) {
    kb.push([{ text: "🔍 Search by BIB (Web)", url: searchBibUrl }]);
  }
  kb.push(...socialRows);

  const resp = await sendMessage(chatId, lines.join("\n"), {
    inline_keyboard: kb
  });

  return Boolean(resp?.ok);
}

async function handleStopRunnerTracking(supabase, telegramId, chatId, callbackQueryId = null, fromNativeStop = false, baseUrl = "https://wans-run-tracker.vercel.app") {
  const existing = await getActiveRunner(supabase, telegramId);
  const todayWib = getWibDateStr();
  const endMs = Date.now();
  const nowIso = new Date(endMs).toISOString();

  const hasLiveRun = Boolean(existing && existing.lat != null && existing.lng != null);
  let runnerTrackPts = [];
  let effectiveEndMs = endMs;

  if (existing && hasLiveRun) {
    const { data: pts } = await supabase
      .from("track_points")
      .select("lat, lng, recorded_at")
      .eq("telegram_id", telegramId)
      .order("id", { ascending: true })
      .limit(500);
    runnerTrackPts = Array.isArray(pts) ? pts : [];

    // Jika pelari sudah berhenti bergerak > 25 detik sebelum menekan Stop, akhiri Moving Time di titik gerak terakhir
    if (!existing.is_paused && runnerTrackPts.length > 0) {
      const lastPt = runnerTrackPts[runnerTrackPts.length - 1];
      const lastPtMs = lastPt?.recorded_at ? new Date(lastPt.recorded_at).getTime() : 0;
      if (Number.isFinite(lastPtMs) && lastPtMs > 0 && endMs - lastPtMs > 25000) {
        effectiveEndMs = lastPtMs;
      }
    }
  }

  const activeSec = hasLiveRun ? calcActiveElapsedSec(existing, effectiveEndMs) : 0;
  const totalDistM = Number(existing?.total_distance_m || 0);
  const distKmNum = totalDistM / 1000;
  const finalPaceSec =
    distKmNum >= 0.05 && activeSec > 0
      ? activeSec / distKmNum
      : Number(existing?.avg_pace_sec || 0);

  if (existing && hasLiveRun) {
    // Simpan snapshot lari ke runner_profiles agar bisa pencet "Lanjutkan Lari Sebelumnya" setelah selesai
    try {
      const pts = runnerTrackPts;

      const prevProfForSnap = await getRunnerProfile(supabase, telegramId);
      const preservedMeta = preserveRunnerSnapMeta(prevProfForSnap?.last_run_snapshot);
      const snapshot = {
        ...preservedMeta,
        total_distance_m: totalDistM,
        elapsed_sec: activeSec,
        avg_pace_sec: finalPaceSec,
        last_lat: existing.lat,
        last_lng: existing.lng,
        track_points: (pts || []).map((p) => [p.lat, p.lng]),
        session_msg_id: Number(existing.session_msg_id) > 0 ? existing.session_msg_id : null,
        live_expires_at: existing.live_expires_at || null,
        last_live_at: existing.updated_at || nowIso,
        saved_at: nowIso,
        run_date: todayWib
      };

      await supabase.from("runner_profiles").upsert(
        {
          telegram_id: telegramId,
          name: existing.name || "Runner",
          bib: existing.bib || "",
          category: existing.category || "",
          community: existing.community || "",
          gender: existing.gender || "",
          outfit_desc: existing.outfit_desc || "",
          outfit_photo_id: existing.outfit_photo_id || "",
          profile_completed: true,
          last_run_snapshot: snapshot,
          updated_at: nowIso
        },
        { onConflict: "telegram_id" }
      );
    } catch (snapErr) {
      console.error("Save run snapshot error:", snapErr);
    }

    await supabase.from("daily_logs").upsert(
      {
        run_date: todayWib,
        telegram_id: telegramId,
        chat_id: chatId,
        name: existing.name || "",
        bib: existing.bib || "",
        community: existing.community || "",
        has_tracked: true,
        vg_marked_met: Boolean(existing.is_met),
        updated_at: nowIso
      },
      { onConflict: "run_date,telegram_id" }
    );
  }

  await supabase.from("track_points").delete().eq("telegram_id", telegramId);
  await supabase.from("runners").delete().eq("telegram_id", telegramId);
  await setSession(supabase, telegramId, "runner", "");

  if (callbackQueryId) {
    await answerCallback(
      callbackQueryId,
      "🎉 Terima kasih sudah berlari! Overlay PNG sedang dikirim. Standby menunggu preview Google Foto di @wans_visual.",
      true
    );
  }

  const km = distKmNum.toFixed(2);
  const pace = formatPace(finalPaceSec);
  const timeStr = formatSecondsHMS(activeSec);

  const thankYouLines = [
    "<b>🏁 Tracking Dihentikan — Terima Kasih!</b>",
    "",
    ...(hasLiveRun
      ? [
          `📏 Jarak tercatat: <b>${km} km</b>`,
          `⏱️ Time: <b>${timeStr}</b>`,
          `⚡ Average Pace: <b>${pace}</b>`,
          ""
        ]
      : []),
    "Data lokasi kamu di website tracking sudah <b>otomatis dihapus</b> demi privasi.",
    ...(hasLiveRun
      ? [
          "Data overlay masih kurang tepat? Tekan <b>📂 Koreksi Overlay (GPX / FIT)</b> lalu kirim file dari Strava/Garmin/Coros.",
          "Ingin sambung lari lagi? Tekan <b>▶️ Lanjutkan Lari Sebelumnya</b> agar jarak &amp; waktu tetap tersambung."
        ]
      : []),
    "",
    "Silakan standby menunggu preview yang linknya akan dishare melalui <b>Google Foto</b> dan pantau informasi terbaru di Instagram <b>@wans_visual</b>.",
    ...(!fromNativeStop
      ? ["", "🔒 <i>Jangan lupa tekan juga <b>Stop Sharing</b> pada pesan Live Location di Telegram ya.</i>"]
      : []),
    "",
    "━━━━━━━━━━━━━━━━━━━━",
    "<b>🎥 Apakah kamu tadi sempat bertemu dengan videografer di rute?</b>",
    "<i>Jika pilih <b>Ya</b> (dan kamu tercatat tracking hari ini), link preview Google Foto akan otomatis dikirim ke chat ini.</i>"
  ];

  const searchBibWebUrl = buildSearchBibWebUrl(baseUrl, telegramId, existing?.bib || "");

  const finishKeyboard = [];
  if (hasLiveRun) {
    finishKeyboard.push([{ text: "📂 Koreksi Overlay (GPX / FIT)", callback_data: "correct_overlay_gpx" }]);
  }
  finishKeyboard.push([{ text: "🔍 Search by BIB (Web)", url: searchBibWebUrl }]);
  if (hasLiveRun) {
    finishKeyboard.push([
      { text: "▶️ Lanjutkan Lari", callback_data: "runner_continue_last" },
      { text: "🔄 Ulang Tracking", callback_data: "runner_restart_fresh" }
    ]);
  }
  finishKeyboard.push([
    { text: "✅ Ya, Ketemu Videografer", callback_data: "confirm_met_yes" },
    { text: "❌ Tidak", callback_data: "confirm_met_no" }
  ]);
  const socialLinks = await getSocialLinks(supabase);
  for (const row of buildTelegramSocialRows(socialLinks)) {
    finishKeyboard.push(row);
  }

  await sendMessage(chatId, thankYouLines.join("\n"), {
    inline_keyboard: finishKeyboard
  });

  // Generate & kirim Overlay PNG Transparan langsung ke Telegram (tanpa perlu remove background)
  if (existing && hasLiveRun) {
    const overlayData = {
      ...existing,
      avg_pace_sec: finalPaceSec
    };
    await sendOverlayPngToTelegram(chatId, overlayData, effectiveEndMs);
  }
}

async function handleStopVideographerLive(supabase, telegramId, chatId, defaultName, baseUrl, callbackQueryId = null, fromNativeStop = false) {
  const endMs = Date.now();
  const nowIso = new Date(endMs).toISOString();

  const { data: prevVg } = await supabase
    .from("videographers")
    .select("*")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  const hadLive = Boolean(prevVg && (prevVg.is_live || prevVg.lat != null));
  const totalDistM = Number(prevVg?.total_distance_m || 0);
  let vgTrackPts = [];
  let effectiveEndMs = endMs;

  if (hadLive) {
    const { data: pts } = await supabase
      .from("vg_track_points")
      .select("lat, lng, recorded_at")
      .eq("telegram_id", telegramId)
      .order("id", { ascending: true })
      .limit(500);
    vgTrackPts = Array.isArray(pts) ? pts : [];

    if (!prevVg.is_paused && vgTrackPts.length > 0) {
      const lastPt = vgTrackPts[vgTrackPts.length - 1];
      const lastPtMs = lastPt?.recorded_at ? new Date(lastPt.recorded_at).getTime() : 0;
      if (Number.isFinite(lastPtMs) && lastPtMs > 0 && endMs - lastPtMs > 25000) {
        effectiveEndMs = lastPtMs;
      }
    }
  }

  const activeSec = hadLive ? calcActiveElapsedSec(prevVg, effectiveEndMs) : 0;
  const distKmNum = totalDistM / 1000;
  const finalPaceSec =
    distKmNum >= 0.05 && activeSec > 0
      ? activeSec / distKmNum
      : Number(prevVg?.avg_pace_sec || 0);

  let snapshot = prevVg?.last_run_snapshot || null;
  const prevVgNotifPrefs = prevVg?.last_run_snapshot?.notif_prefs || null;
  if (hadLive) {
    const pts = vgTrackPts;

    snapshot = {
      total_distance_m: totalDistM,
      elapsed_sec: activeSec,
      avg_pace_sec: finalPaceSec,
      last_lat: prevVg.lat,
      last_lng: prevVg.lng,
      track_points: (pts || []).map((p) => [p.lat, p.lng]),
      session_msg_id: Number(prevVg.live_msg_id) > 0 ? prevVg.live_msg_id : null,
      live_expires_at: prevVg.live_expires_at || null,
      last_live_at: prevVg.live_updated_at || nowIso,
      ...(prevVgNotifPrefs ? { notif_prefs: prevVgNotifPrefs } : {}),
      saved_at: nowIso,
      run_date: getWibDateStr()
    };
  }

  await supabase.from("vg_track_points").delete().eq("telegram_id", telegramId);

  const { data: vg } = await upsertVideographer(supabase, telegramId, defaultName, {
    is_live: false,
    lat: null,
    lng: null,
    live_msg_id: null,
    live_expires_at: null,
    is_paused: false,
    paused_at: null,
    live_updated_at: nowIso,
    last_run_snapshot: snapshot
  });

  if (callbackQueryId) {
    await answerCallback(
      callbackQueryId,
      "🛑 Live Tracking Videografer selesai! Overlay PNG sedang dikirim.",
      true
    );
  }

  await setSession(supabase, telegramId, "videographer", "");

  const km = distKmNum.toFixed(2);
  const timeStr = formatSecondsHMS(activeSec);
  const pace = formatPace(finalPaceSec);

  const lines = [
    "<b>🏁 Live Tracking Videografer Selesai!</b>",
    "",
    ...(hadLive
      ? [
          `📏 Jarak tercatat: <b>${km} km</b>`,
          `⏱️ Time: <b>${timeStr}</b>`,
          `⚡ Average Pace: <b>${pace}</b>`,
          ""
        ]
      : []),
    "Pin live &amp; rute kamu sudah dihapus dari peta.",
    "Data overlay masih kurang tepat? Tekan <b>📂 Koreksi Overlay (GPX / FIT)</b> untuk unggah file dari Strava/Garmin/Coros.",
    ...(!fromNativeStop
      ? ["", "🔒 <i>Jangan lupa tekan Stop Sharing pada pesan Live Location di Telegram juga ya.</i>"]
      : [])
  ];

  const kb = [];
  if (hadLive) {
    kb.push([{ text: "📂 Koreksi Overlay (GPX / FIT)", callback_data: "correct_overlay_gpx" }]);
    kb.push([{ text: "▶️ Lanjutkan Live Sebelumnya", callback_data: "vg_continue_last" }]);
  }
  kb.push([{ text: "🎥 Menu Videografer", callback_data: "menu_videografer" }]);

  await sendMessage(chatId, lines.join("\n"), { inline_keyboard: kb });

  if (hadLive && prevVg) {
    await sendOverlayPngToTelegram(
      chatId,
      {
        name: prevVg.name || defaultName,
        bib: "",
        community: "",
        total_distance_m: totalDistM,
        started_at: prevVg.started_at,
        is_paused: prevVg.is_paused,
        paused_at: prevVg.paused_at,
        total_paused_sec: prevVg.total_paused_sec,
        avg_pace_sec: finalPaceSec
      },
      effectiveEndMs
    );
  }
}

async function addVideographerSpot(supabase, telegramId, defaultName, chatId, lat, lng, customLabel, baseUrl) {
  const { data: vg, error: vgErr } = await upsertVideographer(supabase, telegramId, defaultName, {
    profile_completed: true
  });
  if (vgErr) {
    await notifyDbError(chatId, "membuat profil videografer", vgErr);
    return;
  }

  const { auth } = await ensureVideographerAuth(supabase, telegramId);
  const { data: existingSpots } = await supabase
    .from("videographer_spots")
    .select("id")
    .eq("telegram_id", telegramId);

  const nextNum = (existingSpots?.length || 0) + 1;
  const label = customLabel || `Titik Stay #${nextNum}`;

  const { error: spotErr } = await supabase.from("videographer_spots").insert({
    telegram_id: telegramId,
    label,
    lat,
    lng
  });

  await setSession(supabase, telegramId, "videographer", "");

  if (spotErr) {
    await notifyDbError(chatId, "menyimpan titik stay", spotErr);
    return;
  }

  const mapsUrl = `https://www.google.com/maps?q=${lat},${lng}`;
  await sendMessage(
    chatId,
    [
      "✅ <b>Titik Stay Berhasil Disimpan!</b>",
      `• <b>Nama Spot:</b> ${escapeHtml(label)}`,
      `• <b>Koordinat:</b> <code>${lat.toFixed(6)}, ${lng.toFixed(6)}</code>`,
      `• <a href="${mapsUrl}">Cek di Google Maps</a>`,
      "",
      `Total titik stay kamu sekarang: <b>${nextNum} lokasi</b>.`
    ].join("\n"),
    getVideographerMenu(vg, auth, nextNum, baseUrl)
  );
}

async function openCommunityPrompt(supabase, chatId, telegramId) {
  await setSession(supabase, telegramId, "runner", "awaiting_community");

  const { data: rows } = await supabase
    .from("runner_profiles")
    .select("community")
    .neq("community", "")
    .limit(200);

  const uniqueMap = new Map();
  for (const r of rows || []) {
    const clean = String(r.community || "").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!uniqueMap.has(key)) uniqueMap.set(key, clean);
  }

  const existingList = Array.from(uniqueMap.values()).slice(0, 8);
  const keyboard = [];

  for (let i = 0; i < existingList.length; i += 2) {
    const row = [];
    row.push({
      text: `🤝 ${existingList[i].slice(0, 28)}`,
      callback_data: `pick_comm:${existingList[i].slice(0, 45)}`
    });
    if (existingList[i + 1]) {
      row.push({
        text: `🤝 ${existingList[i + 1].slice(0, 28)}`,
        callback_data: `pick_comm:${existingList[i + 1].slice(0, 45)}`
      });
    }
    keyboard.push(row);
  }

  keyboard.push([{ text: "🚫 Tanpa Komunitas", callback_data: "pick_comm:__NONE__" }]);
  keyboard.push([{ text: "❌ Batal", callback_data: "menu_runner" }]);

  await sendMessage(
    chatId,
    [
      "<b>🤝 Pilih atau Ketik Nama Komunitas Kamu</b>",
      "Jika ada pelari lain dari komunitas yang sama, kalian bisa saling melihat posisi di Web Tracking!",
      "",
      ...(existingList.length
        ? ["Pilih dari komunitas yang sudah terdaftar di bawah, <b>atau ketik langsung</b> nama komunitas kamu di chat ini:"]
        : ["Ketik langsung nama komunitas lari kamu (contoh: <code>Solo Runners</code> atau <code>IndoRunners Jakarta</code>):"])
    ].join("\n"),
    { inline_keyboard: keyboard }
  );
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      status: "OK",
      message: "Webhook Telegram Wans Run Tracker v14.4 aktif."
    });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseSecretKey) {
    console.error("SUPABASE_URL atau SUPABASE_SECRET_KEY belum diset.");
    return res.status(200).json({ ok: false, error: "Server misconfigured" });
  }

  const supabase = createClient(supabaseUrl, supabaseSecretKey, {
    auth: { persistSession: false }
  });

  const baseUrl = getAppBaseUrl(req);

  try {
    const update = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    if (!update) return res.status(200).json({ ok: true });

    // Otomatis hentikan & hapus pelari yang tidak aktif > 1 jam
    await cleanupInactiveRunners(supabase).catch((e) =>
      console.error("Background cleanup error:", e)
    );

    // =========================================================================
    // 1. CALLBACK QUERY (TOMBOL INTERAKTIF)
    // =========================================================================
    if (update.callback_query) {
      const cb = update.callback_query;
      const data = cb.data || "";
      const telegramId = cb.from.id;
      const chatId = cb.message?.chat?.id || telegramId;
      const defaultName = getDefaultName(cb.from);
      const session = await getSession(supabase, telegramId);

      // --- Konfirmasi Ketemu Videografer setelah Stop Tracking ---
      if (data === "confirm_met_yes") {
        const todayWib = getWibDateStr();
        const [{ data: logRow }, runnerProfYes] = await Promise.all([
          supabase
            .from("daily_logs")
            .select("*")
            .eq("run_date", todayWib)
            .eq("telegram_id", telegramId)
            .maybeSingle(),
          getRunnerProfile(supabase, telegramId)
        ]);

        const searchBibYesUrl = buildSearchBibWebUrl(
          baseUrl,
          telegramId,
          logRow?.bib || runnerProfYes?.bib || ""
        );

        if (!logRow || !logRow.has_tracked) {
          await answerCallback(cb.id, "Data tracking hari ini tidak ditemukan.", true);
          await sendMessage(
            chatId,
            "ℹ️ Kamu belum tercatat melakukan live tracking hari ini. Aktifkan Live Location saat berlari agar terdaftar menerima link preview Google Foto.\n\nJika kamu ikut event, kamu tetap bisa cek video lewat tombol <b>Search by BIB</b> di bawah:",
            {
              inline_keyboard: [
                [{ text: "🔍 Search by BIB (Web)", url: searchBibYesUrl }],
                [{ text: "🏠 Menu Utama", callback_data: "menu_runner" }]
              ]
            }
          );
          return res.status(200).json({ ok: true });
        }

        await supabase
          .from("daily_logs")
          .update({
            runner_met_choice: "yes",
            chat_id: chatId,
            updated_at: new Date().toISOString()
          })
          .eq("run_date", todayWib)
          .eq("telegram_id", telegramId);

        await answerCallback(cb.id, "✅ Tercatat! Kamu masuk daftar penerima link Google Foto.");

        const { data: latestLink } = await supabase
          .from("preview_links")
          .select("*")
          .eq("run_date", todayWib)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        const socialLinks = await getSocialLinks(supabase);
        if (latestLink && logRow.last_link_sent_id !== latestLink.id) {
          const sent = await deliverPreviewLinkToRunner(chatId, latestLink, socialLinks, searchBibYesUrl);
          if (sent) {
            await supabase
              .from("daily_logs")
              .update({ last_link_sent_id: latestLink.id })
              .eq("run_date", todayWib)
              .eq("telegram_id", telegramId);
          }
        } else {
          await sendMessage(
            chatId,
            [
              "✅ <b>Tercatat!</b>",
              "Kamu tercatat melakukan tracking hari ini dan bertemu videografer.",
              "",
              "Begitu videografer membagikan link preview <b>Google Foto</b> hari ini, bot akan <b>otomatis mengirimkannya langsung ke chat ini</b>. Untuk event, kamu juga bisa cek video langsung lewat tombol <b>Search by BIB</b> di bawah! 🙌"
            ].join("\n"),
            {
              inline_keyboard: [
                [{ text: "🔍 Search by BIB (Web)", url: searchBibYesUrl }],
                ...buildTelegramSocialRows(socialLinks),
                [{ text: "🏠 Menu Utama", callback_data: "menu_runner" }]
              ]
            }
          );
        }
        return res.status(200).json({ ok: true });
      }

      if (data === "confirm_met_no") {
        const todayWib = getWibDateStr();
        const [, runnerProfNo, socialLinksNo] = await Promise.all([
          supabase
            .from("daily_logs")
            .update({
              runner_met_choice: "no",
              updated_at: new Date().toISOString()
            })
            .eq("run_date", todayWib)
            .eq("telegram_id", telegramId),
          getRunnerProfile(supabase, telegramId),
          getSocialLinks(supabase)
        ]);

        const searchBibNoUrl = buildSearchBibWebUrl(baseUrl, telegramId, runnerProfNo?.bib || "");

        await answerCallback(cb.id, "Terima kasih konfirmasinya!");
        await sendMessage(
          chatId,
          "🙏 Terima kasih sudah mengonfirmasi! Tetap semangat berlari dan siapa tahu kamu tetap terekam saat event — cek langsung lewat tombol <b>Search by BIB</b> atau pantau dokumentasi dari tim <b>@wans_visual</b>.",
          {
            inline_keyboard: [
              [{ text: "🔍 Search by BIB (Web)", url: searchBibNoUrl }],
              ...buildTelegramSocialRows(socialLinksNo),
              [{ text: "🏠 Menu Utama", callback_data: "menu_runner" }]
            ]
          }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_notif_off" || data === "runner_notif_on") {
        const nextEnabled = data === "runner_notif_on";
        const nowIso = new Date().toISOString();
        const [profile, activeRunner] = await Promise.all([
          getRunnerProfile(supabase, telegramId),
          getActiveRunner(supabase, telegramId)
        ]);
        const prevSnap =
          profile?.last_run_snapshot && typeof profile.last_run_snapshot === "object"
            ? profile.last_run_snapshot
            : {};
        const prevRadius = Number(prevSnap?.notif_prefs?.radiusM || 300);
        const nextSnap = {
          ...prevSnap,
          notif_prefs: { enabled: nextEnabled, radiusM: prevRadius }
        };

        await supabase.from("runner_profiles").upsert(
          {
            telegram_id: telegramId,
            name: profile?.name || activeRunner?.name || defaultName,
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

        await answerCallback(
          cb.id,
          nextEnabled
            ? "🔔 Notif dekat videografer diaktifkan!"
            : "🔕 Notif dekat videografer dimatikan."
        );
        await sendMessage(
          chatId,
          nextEnabled
            ? `🔔 <b>Notifikasi Dekat Videografer Diaktifkan!</b>\nBot akan memberi tahu kamu otomatis saat mendekati videografer dalam radius <b>${prevRadius} m</b>.`
            : "🔕 <b>Notifikasi Dekat Videografer Dimatikan.</b>\nKamu bisa mengaktifkannya kembali kapan saja lewat tombol di bawah atau dari menu 🔔 di Web Tracking.",
          {
            inline_keyboard: [
              [
                nextEnabled
                  ? { text: "🔕 Matikan Notif Dekat", callback_data: "runner_notif_off" }
                  : { text: "🔔 Aktifkan Notif Dekat Lagi", callback_data: "runner_notif_on" }
              ],
              [{ text: "🏠 Menu Utama", callback_data: "menu_runner" }]
            ]
          }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_pause") {
        const activeRunner = await getActiveRunner(supabase, telegramId);
        if (!activeRunner || activeRunner.lat == null) {
          await answerCallback(cb.id, "Tidak ada sesi tracking aktif.");
          return res.status(200).json({ ok: true });
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const activeSec = calcActiveElapsedSec(activeRunner, nowMs);
        const km = ((Number(activeRunner.total_distance_m) || 0) / 1000).toFixed(2);
        const timeStr = formatSecondsHMS(activeSec);

        const { data: updated } = await supabase
          .from("runners")
          .update({
            is_paused: true,
            paused_at: nowIso,
            updated_at: nowIso
          })
          .eq("telegram_id", telegramId)
          .select()
          .maybeSingle();

        const profile = await getRunnerProfile(supabase, telegramId);
        await answerCallback(cb.id, "⏸️ Tracking di-pause.");
        await sendMessage(
          chatId,
          [
            "<b>⏸️ Tracking Di-Pause</b>",
            "",
            `📏 Jarak sementara: <b>${km} km</b>`,
            `⏱️ Time sementara: <b>${timeStr}</b>`,
            "",
            "Pencatatan jarak, rute, dan timer dihentikan sementara. Tekan <b>▶️ Lanjutkan Tracking</b> jika sudah siap berlari lagi, atau <b>🛑 Stop &amp; Selesai</b> untuk mengakhiri."
          ].join("\n"),
          getRunnerMenu(profile, updated || { ...activeRunner, is_paused: true }, baseUrl, telegramId)
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_resume") {
        const activeRunner = await getActiveRunner(supabase, telegramId);
        if (!activeRunner || activeRunner.lat == null) {
          await answerCallback(cb.id, "Sesi tidak ditemukan. Coba lanjutkan lari sebelumnya.");
          return res.status(200).json({ ok: true });
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const extraPauseSec =
          activeRunner.is_paused && activeRunner.paused_at
            ? Math.max(0, (nowMs - new Date(activeRunner.paused_at).getTime()) / 1000)
            : 0;
        const newTotalPausedSec = Number(activeRunner.total_paused_sec || 0) + extraPauseSec;

        const liveExpired =
          !activeRunner.session_msg_id ||
          (Boolean(activeRunner.live_expires_at) && new Date(activeRunner.live_expires_at).getTime() <= nowMs);

        const { data: updated } = await supabase
          .from("runners")
          .update({
            is_paused: false,
            paused_at: null,
            total_paused_sec: newTotalPausedSec,
            updated_at: nowIso
          })
          .eq("telegram_id", telegramId)
          .select()
          .maybeSingle();

        // Sinkronkan timestamp titik terakhir agar waktu pause tidak dikurangi dua kali
        await touchLastTrackPoint(supabase, "track_points", telegramId, nowIso);

        const profile = await getRunnerProfile(supabase, telegramId);
        const resumedSec = calcActiveElapsedSec(updated || { ...activeRunner, is_paused: false, paused_at: null, total_paused_sec: newTotalPausedSec }, nowMs);
        const resumedTimeStr = formatSecondsHMS(resumedSec);
        const resumedKm = ((Number(activeRunner.total_distance_m) || 0) / 1000).toFixed(2);
        await answerCallback(cb.id, "▶️ Tracking dilanjutkan!");

        const resumeNote = liveExpired
          ? `📏 Jarak: <b>${resumedKm} km</b> · ⏱️ Time: <b>${resumedTimeStr}</b>\n\n⚠️ <i>Live Location kamu sebelumnya sempat terhenti/habis. Kirim <b>Share My Live Location</b> baru — jarak &amp; waktu kamu otomatis tersambung dari <b>${resumedTimeStr}</b>!</i>`
          : `📏 Jarak: <b>${resumedKm} km</b> · ⏱️ Time dilanjutkan dari: <b>${resumedTimeStr}</b>\n\nPencatatan jarak, rute, dan timer kembali berjalan. Jika Live Location sempat terhenti, kirim Share My Live Location baru untuk langsung menyambung.`;

        if (liveExpired) {
          await setSession(supabase, telegramId, "runner", "awaiting_resume_live");
        } else {
          await setSession(supabase, telegramId, "runner", "just_resumed");
        }

        await sendMessage(
          chatId,
          [
            "<b>▶️ Tracking Dilanjutkan!</b>",
            "",
            resumeNote
          ].join("\n"),
          getRunnerMenu(profile, updated || { ...activeRunner, is_paused: false }, baseUrl, telegramId)
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_continue_last") {
        const profile = await getRunnerProfile(supabase, telegramId);
        const snap = profile?.last_run_snapshot;

        if (!snap || (Number(snap.total_distance_m || 0) <= 0 && Number(snap.elapsed_sec || 0) <= 0)) {
          await answerCallback(cb.id, "Belum ada riwayat lari untuk dilanjutkan.", true);
          return res.status(200).json({ ok: true });
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const elapsedSec = Math.max(0, Number(snap.elapsed_sec || 0));
        const totalDistM = Math.max(0, Number(snap.total_distance_m || 0));
        const syntheticStartIso = new Date(nowMs - elapsedSec * 1000).toISOString();
        const canReuseLive = hasReusableLiveLocation(snap, nowMs);

        const { data: restoredRunner } = await supabase
          .from("runners")
          .upsert(
            {
              telegram_id: telegramId,
              name: profile.name || defaultName,
              bib: profile.bib || "",
              category: profile.category || "",
              community: profile.community || "",
              gender: profile.gender || "",
              outfit_desc: profile.outfit_desc || "",
              outfit_photo_id: profile.outfit_photo_id || "",
              lat: snap.last_lat ?? null,
              lng: snap.last_lng ?? null,
              total_distance_m: totalDistM,
              avg_pace_sec: Number(snap.avg_pace_sec || 0),
              started_at: syntheticStartIso,
              is_paused: !canReuseLive,
              paused_at: canReuseLive ? null : nowIso,
              total_paused_sec: 0,
              session_msg_id: canReuseLive ? snap.session_msg_id : null,
              live_expires_at: canReuseLive ? snap.live_expires_at || null : null,
              is_active: true,
              updated_at: nowIso
            },
            { onConflict: "telegram_id" }
          )
          .select()
          .maybeSingle();

        // Pulihkan garis rute sebelumnya agar tetap tersambung
        await supabase.from("track_points").delete().eq("telegram_id", telegramId);
        if (Array.isArray(snap.track_points) && snap.track_points.length > 0) {
          const restoreRows = snap.track_points.slice(-400).map((pt) => ({
            telegram_id: telegramId,
            lat: Number(pt[0]),
            lng: Number(pt[1]),
            recorded_at: nowIso
          }));
          await supabase.from("track_points").insert(restoreRows);
        }

        const km = (totalDistM / 1000).toFixed(2);
        const timeStr = formatSecondsHMS(elapsedSec);

        if (canReuseLive) {
          await setSession(supabase, telegramId, "runner", "just_resumed");
          await answerCallback(cb.id, "▶️ Tracking langsung dilanjutkan!");
          await sendMessage(
            chatId,
            [
              "<b>▶️ Tracking Langsung Dilanjutkan!</b>",
              "",
              `📏 Menyambung dari jarak: <b>${km} km</b>`,
              `⏱️ Menyambung dari time: <b>${timeStr}</b>`,
              "",
              "⚡ <b>Live Location kamu sebelumnya otomatis tersambung</b> — kamu tidak perlu kirim Live Location ulang!",
              "<i>(Jika Live Location di Telegram sebelumnya sudah sempat kamu Stop Sharing manual, cukup kirim Share My Live Location baru dan jarak/waktu tetap tersambung.)</i>"
            ].join("\n"),
            getRunnerMenu(profile, restoredRunner, baseUrl, telegramId)
          );
          return res.status(200).json({ ok: true });
        }

        await setSession(supabase, telegramId, "runner", "awaiting_resume_live");
        await answerCallback(cb.id, "▶️ Siap melanjutkan lari! Kirim Share My Live Location baru.");

        await sendMessage(
          chatId,
          [
            "<b>▶️ Siap Melanjutkan Lari Sebelumnya!</b>",
            "",
            `📏 Jarak tersimpan: <b>${km} km</b>`,
            `⏱️ Time tersimpan: <b>${timeStr}</b>`,
            "",
            "Sekarang kirim <b>Share My Live Location</b> baru (📎 → Location → <b>Share My Live Location</b>). Jarak, waktu, dan rute kamu akan <b>otomatis tersambung</b> tanpa ulang dari nol!"
          ].join("\n"),
          { inline_keyboard: [[{ text: "🛑 Batalkan & Hapus", callback_data: "runner_stop" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_restart_fresh") {
        const [profile, activeRunner] = await Promise.all([
          getRunnerProfile(supabase, telegramId),
          getActiveRunner(supabase, telegramId)
        ]);
        const snap = profile?.last_run_snapshot;
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();

        const hasActiveLoc = Boolean(activeRunner?.session_msg_id && activeRunner?.lat != null && activeRunner?.lng != null);
        const canReuseSnap = !hasActiveLoc && hasReusableLiveLocation(snap, nowMs);

        if (hasActiveLoc || canReuseSnap) {
          const reuseMsgId = hasActiveLoc ? activeRunner.session_msg_id : snap.session_msg_id;
          const reuseExpiresIso = hasActiveLoc ? activeRunner.live_expires_at || null : snap.live_expires_at || null;
          const rawStartLat = hasActiveLoc ? activeRunner.lat : snap.last_lat;
          const rawStartLng = hasActiveLoc ? activeRunner.lng : snap.last_lng;

          const startSnapped = await snapPointToRoadOrSidewalk(rawStartLat, rawStartLng, await fetchActiveEventRoutes(supabase));
          const startLat = startSnapped.lat;
          const startLng = startSnapped.lng;

          await supabase.from("track_points").delete().eq("telegram_id", telegramId);

          const { data: freshRunner, error: freshErr } = await supabase
            .from("runners")
            .upsert(
              {
                telegram_id: telegramId,
                name: profile?.name || activeRunner?.name || defaultName,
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
                session_msg_id: reuseMsgId,
                live_expires_at: reuseExpiresIso,
                is_active: true,
                updated_at: nowIso
              },
              { onConflict: "telegram_id" }
            )
            .select()
            .maybeSingle();

          if (freshErr) {
            await answerCallback(cb.id, "Gagal memulai ulang tracking.");
            await notifyDbError(chatId, "memulai ulang tracking pelari", freshErr);
            return res.status(200).json({ ok: true });
          }

          await supabase.from("track_points").insert({
            telegram_id: telegramId,
            lat: startLat,
            lng: startLng,
            recorded_at: nowIso
          });

          await supabase.from("daily_logs").upsert(
            {
              run_date: getWibDateStr(),
              telegram_id: telegramId,
              chat_id: chatId,
              name: profile?.name || defaultName,
              bib: profile?.bib || "",
              community: profile?.community || "",
              has_tracked: true,
              updated_at: nowIso
            },
            { onConflict: "run_date,telegram_id" }
          );

          await setSession(supabase, telegramId, "runner", "just_resumed");
          await answerCallback(cb.id, "🟢 Tracking langsung dimulai ulang!");

          if (freshRunner) {
            await notifyVideographersRunnerStartedLive(supabase, freshRunner, baseUrl).catch(() => {});
          }
          await sendMessage(
            chatId,
            [
              "<b>🟢 Live Tracking Langsung Dimulai Ulang (0.00 km)!</b>",
              "",
              "⚡ <b>Live Location kamu sebelumnya masih aktif &amp; langsung tersambung otomatis</b> — kamu tidak perlu kirim Live Location ulang!",
              "<i>(Jika Live Location di Telegram sebelumnya sudah sempat kamu Stop Sharing manual, cukup kirim Share My Live Location baru.)</i>"
            ].join("\n"),
            getRunnerMenu(profile, freshRunner, baseUrl, telegramId)
          );
          return res.status(200).json({ ok: true });
        }

        // Tidak ada Live Location aktif sebelumnya -> arahkan kirim Live Location baru
        await setSession(supabase, telegramId, "runner", "");
        await answerCallback(cb.id, "Kirim Share My Live Location baru untuk mulai tracking.");
        await sendMessage(
          chatId,
          [
            "<b>📍 Mulai Ulang Live Tracking</b>",
            "",
            "Live Location sebelumnya sudah tidak aktif. Kirim <b>Share My Live Location</b> baru (📎 → Location → <b>Share My Live Location</b> → pilih <b>8 jam</b> atau <b>Sampai saya matikan</b>)."
          ].join("\n"),
          getRunnerMenu(profile, null, baseUrl, telegramId)
        );
        return res.status(200).json({ ok: true });
      }

      // --- Pelari Meminta Izin ke Videografer untuk Melanjutkan Tracking setelah Diberhentikan ---
      if (data === "runner_req_vg_continue") {
        const profile = await getRunnerProfile(supabase, telegramId);
        const snap = profile?.last_run_snapshot || null;
        const rName = profile?.name || defaultName;
        const rBib = profile?.bib ? ` (#${profile.bib})` : "";
        const km = ((Number(snap?.total_distance_m) || 0) / 1000).toFixed(2);
        const timeStr = formatSecondsHMS(Number(snap?.elapsed_sec || 0));

        const { data: vgs } = await supabase
          .from("videographers")
          .select("telegram_id, name")
          .limit(20);

        let notifiedCount = 0;
        for (const vg of vgs || []) {
          if (!vg?.telegram_id) continue;
          const sent = await sendMessage(
            vg.telegram_id,
            [
              "<b>🙋 Permintaan Lanjutkan Tracking dari Pelari</b>",
              "",
              `• <b>Pelari:</b> ${escapeHtml(rName)}${escapeHtml(rBib)}`,
              ...(snap
                ? [`• <b>Data terakhir:</b> ${km} km · ⏱️ ${timeStr}`]
                : []),
              "",
              "Pelari ini sebelumnya dihapus/dihentikan dari peta dan meminta izin untuk <b>melanjutkan tracking</b>. Izinkan?"
            ].join("\n"),
            {
              inline_keyboard: [
                [{ text: `✅ Izinkan & Lanjutkan (${rName.slice(0, 20)})`, callback_data: `vg_approve_cont_${telegramId}` }],
                [{ text: "❌ Tolak", callback_data: `vg_reject_cont_${telegramId}` }]
              ]
            }
          );
          if (sent?.ok) notifiedCount += 1;
        }

        await answerCallback(
          cb.id,
          notifiedCount > 0
            ? "✅ Permintaan sudah dikirim ke Videografer!"
            : "⚠️ Videografer tidak ditemukan, kamu tetap bisa lanjutkan langsung."
        );

        await sendMessage(
          chatId,
          notifiedCount > 0
            ? [
                "✅ <b>Permintaan Terkirim ke Videografer!</b>",
                "",
                "Tunggu sebentar sampai videografer menyetujui — begitu diizinkan, tracking kamu akan otomatis dilanjutkan kembali di peta.",
                "Jika kamu sebenarnya sudah selesai lari, tekan <b>🛑 Stop &amp; Selesai</b> di bawah:"
              ].join("\n")
            : "ℹ️ Videografer belum terhubung. Kamu bisa langsung tekan <b>▶️ Lanjutkan</b> atau <b>🛑 Stop &amp; Selesai</b> di bawah:",
          {
            inline_keyboard: [
              [{ text: "🛑 Stop & Selesai (Overlay + BIB)", callback_data: "runner_stop_from_snap" }],
              [{ text: "🏠 Menu Utama", callback_data: "menu_runner" }]
            ]
          }
        );
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("vg_approve_cont_")) {
        const targetRunnerId = Number(data.replace("vg_approve_cont_", ""));
        if (!targetRunnerId || !Number.isFinite(targetRunnerId)) {
          await answerCallback(cb.id, "ID pelari tidak valid.");
          return res.status(200).json({ ok: true });
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const profile = await getRunnerProfile(supabase, targetRunnerId);
        const snap = profile?.last_run_snapshot || null;
        const reusableLive = await findReusableLiveLocationForUser(supabase, targetRunnerId, nowMs);
        const routePolylines = await fetchActiveEventRoutes(supabase);

        const elapsedSec = Math.max(0, Number(snap?.elapsed_sec || 0));
        const totalDistM = Math.max(0, Number(snap?.total_distance_m || 0));
        const syntheticStartIso = new Date(nowMs - elapsedSec * 1000).toISOString();
        const canReuseLive = Boolean(reusableLive);

        let restoreLat = canReuseLive ? reusableLive.last_lat : snap?.last_lat ?? null;
        let restoreLng = canReuseLive ? reusableLive.last_lng : snap?.last_lng ?? null;
        if (restoreLat != null && restoreLng != null) {
          const snapped = await snapPointToRoadOrSidewalk(restoreLat, restoreLng, routePolylines);
          restoreLat = snapped.lat;
          restoreLng = snapped.lng;
        }

        const { data: restoredRunner } = await supabase
          .from("runners")
          .upsert(
            {
              telegram_id: targetRunnerId,
              name: profile?.name || "Runner",
              bib: profile?.bib || "",
              category: profile?.category || "",
              community: profile?.community || "",
              gender: profile?.gender || "",
              outfit_desc: profile?.outfit_desc || "",
              outfit_photo_id: profile?.outfit_photo_id || "",
              lat: restoreLat,
              lng: restoreLng,
              total_distance_m: totalDistM,
              avg_pace_sec: Number(snap?.avg_pace_sec || 0),
              started_at: syntheticStartIso,
              is_paused: !canReuseLive,
              paused_at: canReuseLive ? null : nowIso,
              total_paused_sec: 0,
              session_msg_id: canReuseLive ? reusableLive.session_msg_id : null,
              live_expires_at: canReuseLive ? reusableLive.live_expires_at || null : null,
              is_active: true,
              updated_at: nowIso
            },
            { onConflict: "telegram_id" }
          )
          .select()
          .maybeSingle();

        await supabase.from("track_points").delete().eq("telegram_id", targetRunnerId);
        if (Array.isArray(snap?.track_points) && snap.track_points.length > 0) {
          const restoreRows = snap.track_points.slice(-400).map((pt) => ({
            telegram_id: targetRunnerId,
            lat: Number(pt[0]),
            lng: Number(pt[1]),
            recorded_at: nowIso
          }));
          if (restoreLat != null && restoreLng != null) {
            restoreRows.push({ telegram_id: targetRunnerId, lat: restoreLat, lng: restoreLng, recorded_at: nowIso });
          }
          await supabase.from("track_points").insert(restoreRows);
        } else if (restoreLat != null && restoreLng != null) {
          await supabase.from("track_points").insert({
            telegram_id: targetRunnerId,
            lat: restoreLat,
            lng: restoreLng,
            recorded_at: nowIso
          });
        }

        await setSession(supabase, targetRunnerId, "runner", canReuseLive ? "just_resumed" : "awaiting_resume_live");

        const km = (totalDistM / 1000).toFixed(2);
        const timeStr = formatSecondsHMS(elapsedSec);
        const rName = profile?.name || "Pelari";

        await answerCallback(cb.id, `✅ Tracking ${rName} dilanjutkan!`);
        await sendMessage(
          chatId,
          `✅ Permintaan disetujui! <b>${escapeHtml(rName)}</b> (${km} km) sudah kembali aktif di peta tracking.`
        );

        await sendMessage(
          targetRunnerId,
          canReuseLive
            ? [
                "<b>✅ Videografer Menyetujui — Tracking Kamu Dilanjutkan!</b>",
                "",
                `📏 Menyambung dari jarak: <b>${km} km</b> · ⏱️ Time: <b>${timeStr}</b>`,
                "⚡ Live Location Telegram kamu otomatis tersambung tanpa perlu kirim ulang!"
              ].join("\n")
            : [
                "<b>✅ Videografer Menyetujui — Siap Melanjutkan Tracking!</b>",
                "",
                `📏 Jarak tersimpan: <b>${km} km</b> · ⏱️ Time: <b>${timeStr}</b>`,
                "Kirim <b>Share My Live Location</b> baru (📎 → Location → Share My Live Location) untuk menyambungkan posisi kamu kembali."
              ].join("\n"),
          getRunnerMenu(profile, restoredRunner, baseUrl, targetRunnerId)
        );
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("vg_reject_cont_")) {
        const targetRunnerId = Number(data.replace("vg_reject_cont_", ""));
        await answerCallback(cb.id, "Permintaan ditolak.");
        await sendMessage(chatId, "✕ Permintaan melanjutkan tracking ditolak.");
        if (targetRunnerId && Number.isFinite(targetRunnerId)) {
          const prof = await getRunnerProfile(supabase, targetRunnerId);
          const bibUrl = buildSearchBibWebUrl(baseUrl, targetRunnerId, prof?.bib || "");
          await sendMessage(
            targetRunnerId,
            "ℹ️ Videografer belum mengaktifkan kembali sesi tracking sebelumnya. Kamu bisa tekan <b>🛑 Stop &amp; Selesai</b> untuk mengambil Overlay PNG atau cek hasil dokumentasi lewat <b>Search by BIB</b>.",
            {
              inline_keyboard: [
                [{ text: "🛑 Stop & Selesai (Overlay + BIB)", callback_data: "runner_stop_from_snap" }],
                [{ text: "🔍 Search by BIB (Web)", url: bibUrl }],
                [{ text: "🏠 Menu Utama", callback_data: "menu_runner" }]
              ]
            }
          );
        }
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_stop_from_snap") {
        const [activeRunner, profile] = await Promise.all([
          getActiveRunner(supabase, telegramId),
          getRunnerProfile(supabase, telegramId)
        ]);

        // Jika ternyata masih ada sesi aktif di tabel runners, pakai handleStopRunnerTracking standar
        if (activeRunner && activeRunner.lat != null && activeRunner.lng != null) {
          await handleStopRunnerTracking(supabase, telegramId, chatId, cb.id, false, baseUrl);
          return res.status(200).json({ ok: true });
        }

        const snap = profile?.last_run_snapshot || null;
        const todayWib = getWibDateStr();
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const totalDistM = Number(snap?.total_distance_m || 0);
        const activeSec = Math.max(0, Number(snap?.elapsed_sec || 0));
        const distKmNum = totalDistM / 1000;
        const finalPaceSec =
          distKmNum >= 0.05 && activeSec > 0
            ? activeSec / distKmNum
            : Number(snap?.avg_pace_sec || 0);
        const hasRunData = totalDistM > 0 || activeSec > 0;

        await supabase.from("track_points").delete().eq("telegram_id", telegramId);
        await supabase.from("runners").delete().eq("telegram_id", telegramId);
        await setSession(supabase, telegramId, "runner", "");

        if (hasRunData) {
          await supabase.from("daily_logs").upsert(
            {
              run_date: todayWib,
              telegram_id: telegramId,
              chat_id: chatId,
              name: profile?.name || defaultName,
              bib: profile?.bib || "",
              community: profile?.community || "",
              has_tracked: true,
              updated_at: nowIso
            },
            { onConflict: "run_date,telegram_id" }
          );
        }

        await answerCallback(cb.id, "🏁 Tracking diselesaikan! Overlay PNG & tombol Cek BIB siap.", true);

        const km = distKmNum.toFixed(2);
        const timeStr = formatSecondsHMS(activeSec);
        const pace = formatPace(finalPaceSec);
        const searchBibWebUrl = buildSearchBibWebUrl(baseUrl, telegramId, profile?.bib || "");
        const socialLinks = await getSocialLinks(supabase);

        const kb = [];
        if (hasRunData) {
          kb.push([{ text: "📂 Koreksi Overlay (GPX / FIT)", callback_data: "correct_overlay_gpx" }]);
        }
        kb.push([{ text: "🔍 Search by BIB (Web)", url: searchBibWebUrl }]);
        kb.push([
          { text: "✅ Ya, Ketemu Videografer", callback_data: "confirm_met_yes" },
          { text: "❌ Tidak", callback_data: "confirm_met_no" }
        ]);
        for (const row of buildTelegramSocialRows(socialLinks)) {
          kb.push(row);
        }

        await sendMessage(
          chatId,
          [
            "<b>🏁 Tracking Dihentikan — Terima Kasih!</b>",
            "",
            ...(hasRunData
              ? [
                  `📏 Jarak tercatat: <b>${km} km</b>`,
                  `⏱️ Time: <b>${timeStr}</b>`,
                  `⚡ Average Pace: <b>${pace}</b>`,
                  ""
                ]
              : []),
            "Data lokasi kamu di website tracking sudah dihapus demi privasi.",
            "🔒 <i>Jangan lupa tekan juga <b>Stop Sharing</b> pada pesan Live Location di Telegram ya.</i>",
            "",
            "━━━━━━━━━━━━━━━━━━━━",
            "<b>🎥 Apakah kamu tadi sempat bertemu dengan videografer di rute?</b>"
          ].join("\n"),
          { inline_keyboard: kb }
        );

        if (hasRunData) {
          await sendOverlayPngToTelegram(
            chatId,
            {
              name: profile?.name || defaultName,
              bib: profile?.bib || "",
              community: profile?.community || "",
              total_distance_m: totalDistM,
              started_at: new Date(nowMs - activeSec * 1000).toISOString(),
              is_paused: false,
              paused_at: null,
              total_paused_sec: 0,
              avg_pace_sec: finalPaceSec
            },
            nowMs
          );
        }
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_stop") {
        await handleStopRunnerTracking(supabase, telegramId, chatId, cb.id, false, baseUrl);
        return res.status(200).json({ ok: true });
      }

      if (data === "menu_runner") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "runner", "");
        await sendRunnerWelcome(supabase, chatId, telegramId, baseUrl);
        return res.status(200).json({ ok: true });
      }

      if (data === "menu_videografer") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "");
        const { data: vg, error: vgErr } = await upsertVideographer(supabase, telegramId, defaultName, {});
        if (vgErr) {
          await notifyDbError(chatId, "membuka mode videografer", vgErr);
          return res.status(200).json({ ok: true });
        }
        await sendVideographerWelcome(supabase, chatId, vg, baseUrl);
        return res.status(200).json({ ok: true });
      }

      // --- Submenu Profil Pelari ---
      if (data === "runner_set_pin") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "runner", "awaiting_runner_pin");
        await sendMessage(
          chatId,
          [
            "<b>🔐 Atur PIN Login Web Pelari (6 Digit)</b>",
            "",
            "PIN ini digunakan untuk <b>Login Pelari</b> langsung saat kamu membuka website tanpa lewat Bot Telegram (mirip Mode Videografer).",
            "Setelah login pakai PIN, profil, foto outfit, kontrol tracking, dan GPS Browser/Telegram langsung sinkron!",
            "",
            "Ketik <b>6 digit angka PIN</b> kamu sekarang (contoh: <code>270603</code>):"
          ].join("\n"),
          { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_runner" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_profile_menu") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "runner", "");
        const p = await getRunnerProfile(supabase, telegramId);
        await sendMessage(
          chatId,
          [
            "<b>📝 Pengaturan Profil & Komunitas</b>",
            "",
            `• <b>Nama:</b> ${escapeHtml(p?.name || defaultName)}`,
            `• <b>No BIB:</b> ${p?.bib ? `#${escapeHtml(p.bib)}` : "-"}`,
            `• <b>Kategori:</b> ${escapeHtml(p?.category || "-")}`,
            `• <b>Komunitas:</b> ${escapeHtml(p?.community || "Belum diisi")}`,
            "",
            "Pilih data yang ingin diisi atau diubah:"
          ].join("\n"),
          getRunnerProfileSubmenu()
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_set_name_bib") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "runner", "awaiting_profile");
        await sendMessage(
          chatId,
          [
            "<b>✏️ Atur Nama, No BIB & Kategori</b>",
            "Ketik dan kirim data kamu dengan pemisah garis tegak <code>|</code>:",
            "",
            "<code>Nama | No BIB | Kategori</code>",
            "",
            "<b>Contoh:</b>",
            "• <code>Wahyu Rismawan | 1042 | 10K</code>",
            "• <code>Wahyu Rismawan | 1042</code> (tanpa kategori)"
          ].join("\n"),
          { inline_keyboard: [[{ text: "❌ Batal", callback_data: "runner_profile_menu" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_set_community") {
        await answerCallback(cb.id);
        await openCommunityPrompt(supabase, chatId, telegramId);
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("pick_comm:")) {
        const val = data.slice("pick_comm:".length);
        const community = val === "__NONE__" ? "" : val.trim().slice(0, 50);

        const { profile, activeRunner, error } = await upsertRunnerProfile(supabase, telegramId, defaultName, {
          community
        });

        if (error) {
          await answerCallback(cb.id, "Gagal menyimpan komunitas");
          await notifyDbError(chatId, "menyimpan komunitas", error);
          return res.status(200).json({ ok: true });
        }

        await setSession(supabase, telegramId, "runner", "");
        await answerCallback(cb.id, community ? `✅ Komunitas: ${community}` : "✅ Komunitas dikosongkan");

        await sendMessage(
          chatId,
          community
            ? `✅ Komunitas kamu diatur ke <b>${escapeHtml(community)}</b>.\nPelari lain yang memilih komunitas sama akan terlihat di peta Web Tracking kamu!`
            : "✅ Komunitas dikosongkan. Di Web Tracking kamu hanya akan melihat posisi Videografer.",
          getRunnerMenu(profile, activeRunner, baseUrl, telegramId)
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_set_outfit") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "runner", "awaiting_outfit");
        await sendMessage(
          chatId,
          [
            "<b>👕 Foto Outfit, Ciri-ciri & Gender</b>",
            "",
            "1️⃣ Pilih <b>Gender</b> lewat tombol di bawah.",
            "2️⃣ Kirim <b>Foto Outfit</b> kamu (boleh sekalian tulis ciri outfit di caption), <i>atau</i> ketik ciri-ciri outfit kamu di chat ini.",
            "",
            "<i>Contoh: Jersey navy, celana hitam, sepatu hijau neon, topi putih</i>"
          ].join("\n"),
          getGenderKeyboard()
        );
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("runner_gender_")) {
        const gender = data.replace("runner_gender_", "");
        const { error } = await upsertRunnerProfile(supabase, telegramId, defaultName, { gender });
        if (error) {
          await answerCallback(cb.id, "Gagal menyimpan gender");
          await notifyDbError(chatId, "menyimpan gender", error);
          return res.status(200).json({ ok: true });
        }
        await setSession(supabase, telegramId, "runner", "awaiting_outfit");
        await answerCallback(cb.id, `✅ Gender disimpan: ${gender}`);
        await sendMessage(
          chatId,
          `✅ Gender diatur ke <b>${escapeHtml(gender)}</b>.\n\nSekarang kirim <b>Foto Outfit</b> (boleh pakai caption) atau ketik <b>ciri-ciri outfit</b> kamu. Jika sudah cukup, tekan tombol selesai.`,
          { inline_keyboard: [[{ text: "✅ Selesai & Kembali ke Menu", callback_data: "menu_runner" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_live_guide") {
        await setSession(supabase, telegramId, "runner", "");
        const [profile, activeRunner] = await Promise.all([
          getRunnerProfile(supabase, telegramId),
          getActiveRunner(supabase, telegramId)
        ]);

        // Jika sebelumnya sudah share Live Location dan masih aktif -> langsung masuk tracking tanpa perlu share ulang!
        const nowMs = Date.now();
        const snap =
          !activeRunner || activeRunner.lat == null
            ? await findReusableLiveLocationForUser(supabase, telegramId, nowMs)
            : null;
        if ((!activeRunner || activeRunner.lat == null) && snap) {
          const nowIso = new Date(nowMs).toISOString();
          const startSnapped = await snapPointToRoadOrSidewalk(snap.last_lat, snap.last_lng, await fetchActiveEventRoutes(supabase));
          const startLat = startSnapped.lat;
          const startLng = startSnapped.lng;

          await supabase.from("track_points").delete().eq("telegram_id", telegramId);
          const { data: autoStarted } = await supabase
            .from("runners")
            .upsert(
              {
                telegram_id: telegramId,
                name: profile?.name || defaultName,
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
                session_msg_id: snap.session_msg_id,
                live_expires_at: snap.live_expires_at || null,
                is_active: true,
                updated_at: nowIso
              },
              { onConflict: "telegram_id" }
            )
            .select()
            .maybeSingle();

          await supabase.from("track_points").insert({
            telegram_id: telegramId,
            lat: startLat,
            lng: startLng,
            recorded_at: nowIso
          });

          await supabase.from("daily_logs").upsert(
            {
              run_date: getWibDateStr(),
              telegram_id: telegramId,
              chat_id: chatId,
              name: profile?.name || defaultName,
              bib: profile?.bib || "",
              community: profile?.community || "",
              has_tracked: true,
              updated_at: nowIso
            },
            { onConflict: "run_date,telegram_id" }
          );

          await setSession(supabase, telegramId, "runner", "just_resumed");
          await answerCallback(cb.id, "🟢 Live Tracking langsung aktif!");
          if (autoStarted) {
            await notifyVideographersRunnerStartedLive(supabase, autoStarted, baseUrl).catch(() => {});
          }
          await sendMessage(
            chatId,
            [
              "<b>🟢 Live Tracking Langsung Aktif (0.00 km)!</b>",
              "",
              "⚡ <b>Live Location Telegram kamu sebelumnya masih aktif dan langsung disambungkan otomatis</b> — tidak perlu kirim Live Location ulang.",
              "",
              "<i>Jika kamu sebelumnya sudah menekan Stop Sharing di Telegram, cukup kirim Share My Live Location baru (📎 → Location → Share My Live Location).</i>"
            ].join("\n"),
            getRunnerMenu(profile, autoStarted, baseUrl, telegramId)
          );
          return res.status(200).json({ ok: true });
        }

        await answerCallback(cb.id);
        await sendMessage(
          chatId,
          [
            "<b>📍 Cara Mengaktifkan Live Location Pelari</b>",
            "",
            "1. Tekan ikon <b>klip 📎</b> (lampiran) di kolom chat bawah",
            "2. Pilih menu <b>Location</b>",
            "3. Pilih <b>Share My Live Location</b> <i>(jangan Send My Current Location)</i>",
            "4. Pilih durasi <b>8 jam</b> atau <b>Sampai saya matikan (Until I turn it off)</b> — <i>khusus iPhone jangan dibiarkan di default 15 menit</i> — lalu tekan <b>Share</b>",
            "",
            "<b>🔋 Tips Agar Lokasi Tidak Terputus di Latar Belakang:</b>",
            "• Atur Izin Lokasi Telegram ke <b>Izinkan sepanjang waktu / Always</b>",
            "• Matikan pembatasan baterai Telegram (pilih <b>Tidak dibatasi / Unrestricted</b>)",
            "• Kunci (Lock) aplikasi Telegram di Recent Apps lalu matikan layar HP saat berlari",
            "",
            "🔒 <b>Tenang, Live Location kamu aman!</b> Lokasi hanya dapat dilihat oleh <b>videografer</b> dan <b>teman di komunitas yang sama</b> (tidak terbuka ke publik), serta otomatis berhenti &amp; terhapus saat selesai atau tidak aktif &gt;1 jam."
          ].join("\n"),
          getRunnerMenu(profile, activeRunner, baseUrl, telegramId)
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "view_videographer") {
        await answerCallback(cb.id);
        await sendVideographerInfoToUser(supabase, chatId, telegramId, session.role, baseUrl);
        return res.status(200).json({ ok: true });
      }

      // --- Callback khusus Videografer ---
      if (data === "vg_notif_off" || data === "vg_notif_on") {
        const nextEnabled = data === "vg_notif_on";
        const nowIso = new Date().toISOString();
        const { data: vgRow } = await upsertVideographer(supabase, telegramId, defaultName, {});
        const prevSnap =
          vgRow?.last_run_snapshot && typeof vgRow.last_run_snapshot === "object"
            ? vgRow.last_run_snapshot
            : {};
        const prevRadius = Number(prevSnap?.notif_prefs?.radiusM || 300);
        const nextSnap = {
          ...prevSnap,
          notif_prefs: { enabled: nextEnabled, radiusM: prevRadius }
        };

        await supabase
          .from("videographers")
          .update({ last_run_snapshot: nextSnap, updated_at: nowIso })
          .eq("telegram_id", telegramId);

        await answerCallback(
          cb.id,
          nextEnabled
            ? "🔔 Notif Telegram Videografer diaktifkan!"
            : "🔕 Notif Telegram Videografer dimatikan."
        );
        await sendMessage(
          chatId,
          nextEnabled
            ? `🔔 <b>Notifikasi Bot Telegram Videografer Aktif!</b>\nBot akan mengirim pesan teks saat pelari baru Live Location atau mendekat dalam radius <b>${prevRadius} m</b>.`
            : "🔕 <b>Notifikasi Bot Telegram Videografer Dimatikan.</b>\nKamu bisa mengaktifkannya kembali kapan saja lewat tombol di bawah atau dari ikon 🔔 di Web Videografer.",
          {
            inline_keyboard: [
              [
                nextEnabled
                  ? { text: "🔕 Matikan Notif Telegram", callback_data: "vg_notif_off" }
                  : { text: "🔔 Aktifkan Notif Telegram Lagi", callback_data: "vg_notif_on" }
              ],
              [{ text: "🎥 Menu Videografer", callback_data: "menu_videografer" }]
            ]
          }
        );
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("vg_mark_met_")) {
        const targetRunnerId = Number(data.replace("vg_mark_met_", ""));
        if (!targetRunnerId || !Number.isFinite(targetRunnerId)) {
          await answerCallback(cb.id, "ID pelari tidak valid.");
          return res.status(200).json({ ok: true });
        }

        const nowIso = new Date().toISOString();
        const todayWib = getWibDateStr();
        const { data: updatedRunner } = await supabase
          .from("runners")
          .update({ is_met: true, met_at: nowIso })
          .eq("telegram_id", targetRunnerId)
          .select("telegram_id, name, bib")
          .maybeSingle();

        await supabase
          .from("daily_logs")
          .update({ vg_marked_met: true, updated_at: nowIso })
          .eq("run_date", todayWib)
          .eq("telegram_id", targetRunnerId);

        const rLabel = updatedRunner
          ? `${updatedRunner.name || "Pelari"}${updatedRunner.bib ? ` (#${updatedRunner.bib})` : ""}`
          : `Pelari #${targetRunnerId}`;

        await answerCallback(cb.id, `✓ ${rLabel} ditandai sudah bertemu!`);
        await sendMessage(
          chatId,
          `✅ <b>${escapeHtml(rLabel)}</b> ditandai <b>Sudah Bertemu</b> (notifikasi dekat untuk pelari ini dihentikan).`
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_standby_menu") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "");
        const { data: vg } = await upsertVideographer(supabase, telegramId, defaultName, {});
        const isStb = Boolean(vg?.is_standby);
        await sendMessage(
          chatId,
          [
            "<b>⚡ Menu Status Standby Videografer</b>",
            "",
            `Status kamu saat ini: <b>${isStb ? "🟢 STANDBY ON" : "⚪ STANDBY OFF"}</b>`,
            "",
            "Status standby ini akan langsung terlihat secara realtime oleh para pelari di website maupun bot (dan bisa juga di-ON/OFF langsung dari website)."
          ].join("\n"),
          getVideographerStandbyMenu(isStb)
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_standby_on" || data === "vg_standby_off") {
        const nextStandby = data === "vg_standby_on";
        const nowIso = new Date().toISOString();
        const { data: vg, error } = await upsertVideographer(supabase, telegramId, defaultName, {
          is_standby: nextStandby,
          standby_updated_at: nowIso
        });
        if (error) {
          await answerCallback(cb.id, "Gagal mengubah standby");
          await notifyDbError(chatId, "mengubah status standby", error);
          return res.status(200).json({ ok: true });
        }
        await answerCallback(
          cb.id,
          nextStandby ? "🟢 Status Standby: ON" : "⚪ Status Standby: OFF"
        );
        await setSession(supabase, telegramId, "videographer", "");
        await sendVideographerWelcome(supabase, chatId, vg, baseUrl);
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_set_pin") {
        await answerCallback(cb.id);
        await promptVideographerPinSetup(supabase, chatId, telegramId, false);
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_live_guide") {
        await setSession(supabase, telegramId, "videographer", "");
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();

        const { data: currentVg } = await supabase
          .from("videographers")
          .select("*")
          .eq("telegram_id", telegramId)
          .maybeSingle();

        // Jika sudah live aktif, langsung tampilkan menu videografer
        if (currentVg?.is_live && currentVg.lat != null && currentVg.lng != null) {
          await answerCallback(cb.id, "📡 Live Tracking Videografer sudah aktif!");
          await sendVideographerWelcome(supabase, chatId, currentVg, baseUrl);
          return res.status(200).json({ ok: true });
        }

        // Cek apakah Live Location Telegram kamu sebelumnya masih aktif -> langsung sambungkan otomatis!
        const reusableLive = await findReusableLiveLocationForUser(supabase, telegramId, nowMs);
        if (reusableLive) {
          const startSnapped = await snapPointToRoadOrSidewalk(reusableLive.last_lat, reusableLive.last_lng, await fetchActiveEventRoutes(supabase));
          const startLat = startSnapped.lat;
          const startLng = startSnapped.lng;

          await supabase.from("vg_track_points").delete().eq("telegram_id", telegramId);

          const { data: autoVg, error: autoVgErr } = await upsertVideographer(supabase, telegramId, defaultName, {
            lat: startLat,
            lng: startLng,
            total_distance_m: 0,
            avg_pace_sec: 0,
            started_at: nowIso,
            is_paused: false,
            paused_at: null,
            total_paused_sec: 0,
            is_live: true,
            live_msg_id: reusableLive.session_msg_id,
            live_expires_at: reusableLive.live_expires_at || null,
            live_updated_at: nowIso,
            profile_completed: true
          });

          if (!autoVgErr && autoVg) {
            await supabase.from("vg_track_points").insert({
              telegram_id: telegramId,
              lat: startLat,
              lng: startLng,
              recorded_at: nowIso
            });

            await setSession(supabase, telegramId, "videographer", "vg_just_resumed");
            const [{ auth }, { data: spots }] = await Promise.all([
              ensureVideographerAuth(supabase, telegramId),
              supabase.from("videographer_spots").select("id").eq("telegram_id", telegramId)
            ]);

            await answerCallback(cb.id, "📡 Live Tracking Videografer langsung aktif!");
            await sendMessage(
              chatId,
              [
                `<b>📡 Live Tracking Videografer Langsung Aktif!</b>`,
                "",
                `⚡ <b>Live Location Telegram kamu sebelumnya otomatis tersambung</b> — tidak perlu kirim Share My Live Location ulang. Pin <b>🎥 LIVE (${escapeHtml(autoVg.name)})</b> sudah tampil realtime di peta!`,
                "",
                "<i>(Jika sebelumnya kamu sudah menekan Stop Sharing manual di Telegram, cukup kirim Share My Live Location baru dan posisi langsung tersambung.)</i>"
              ].join("\n"),
              getVideographerMenu(autoVg, auth, spots?.length || 0, baseUrl)
            );
            return res.status(200).json({ ok: true });
          }
        }

        await answerCallback(cb.id);
        await sendMessage(
          chatId,
          [
            "<b>📡 Cara Mengaktifkan Live Tracking Videografer</b>",
            "",
            "1. Tekan ikon <b>klip 📎</b> di kolom chat bawah",
            "2. Pilih <b>Location</b> → <b>Share My Live Location</b>",
            "3. Pilih durasi (misal <b>8 jam</b> atau <b>Sampai saya matikan</b>), lalu tekan <b>Share</b>",
            "",
            "Posisi kamu akan tampil bergerak realtime dengan pin <b>🎥 LIVE</b> di peta pelari dan videografer!"
          ].join("\n"),
          { inline_keyboard: [[{ text: "⬅️ Menu Videografer", callback_data: "menu_videografer" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      // --- Koreksi Overlay dengan File GPX / FIT atau Manual (Pelari & Videografer) ---
      if (data === "correct_overlay_gpx") {
        await answerCallback(cb.id);
        const roleForOverlay = session.role === "videographer" ? "videographer" : "runner";
        await setSession(supabase, telegramId, roleForOverlay, "awaiting_overlay_file");
        await sendMessage(
          chatId,
          [
            "<b>📂 Koreksi Overlay dengan File GPX / FIT</b>",
            "",
            "Kirim file <b>.GPX</b> atau <b>.FIT</b> (ekspor dari Garmin, Coros, Zepp, Huawei, Strava, dll) langsung ke chat ini sebagai <b>File / Document</b> (📎 → File).",
            "<i>💡 Tips: Jika tersedia di aplikasi jam, file <b>.FIT</b> paling presisi karena menyimpan langsung durasi &amp; jarak resmi jam.</i>",
            "",
            "Atau kamu juga bisa langsung ketuk <b>Input Manual</b> untuk memasukkan angka persis dari layar jam:"
          ].join("\n"),
          {
            inline_keyboard: [
              [{ text: "✏️ Input Manual (Jarak & Time)", callback_data: "ov_manual|0" }],
              [
                {
                  text: "❌ Batal",
                  callback_data: roleForOverlay === "videographer" ? "menu_videografer" : "menu_runner"
                }
              ]
            ]
          }
        );
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("ov_pick|")) {
        const parts = data.split("|");
        const distKmNum = Number(parts[1]);
        const timeSec = Number(parts[2]);
        const modeCode = parts[3] || "act";
        const modeLabel =
          modeCode === "mov" ? "Moving Time" : modeCode === "elp" ? "Elapsed Time" : "Activity Time";

        if (!Number.isFinite(distKmNum) || !Number.isFinite(timeSec) || timeSec <= 0) {
          await answerCallback(cb.id, "Data overlay tidak valid.", true);
          return res.status(200).json({ ok: true });
        }

        await answerCallback(cb.id, `🎨 Membuat overlay (${modeLabel})...`);
        const roleForOverlay = session.role === "videographer" ? "videographer" : "runner";
        const profileObj =
          roleForOverlay === "videographer"
            ? (await supabase.from("videographers").select("*").eq("telegram_id", telegramId).maybeSingle()).data
            : await getRunnerProfile(supabase, telegramId);

        await sendDirectOverlayPng(
          chatId,
          roleForOverlay,
          profileObj,
          distKmNum,
          timeSec,
          modeLabel,
          modeLabel,
          defaultName
        );
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("ov_manual|")) {
        await answerCallback(cb.id);
        const defaultDistStr = data.split("|")[1] || "0";
        const defaultDist = Number(defaultDistStr) || 0;
        const roleForOverlay = session.role === "videographer" ? "videographer" : "runner";
        await setSession(supabase, telegramId, roleForOverlay, `awaiting_manual_overlay|${defaultDist.toFixed(2)}`);

        const lines = [
          "<b>✏️ Input Manual Jarak &amp; Time Overlay</b>",
          "Ketik angka persis dari aplikasi sportwatch kamu dengan format:",
          "",
          "<code>Jarak_KM | HH:MM:SS</code>",
          "",
          "<b>Contoh:</b>",
          "• <code>5.02 | 00:28:15</code>",
          "• <code>10.00 | 54:12</code>",
          ...(defaultDist > 0
            ? [`• Atau cukup ketik waktunya saja <code>00:28:15</code> (otomatis memakai jarak <b>${defaultDist.toFixed(2)} km</b> dari file)`]
            : []),
          "",
          "<i>Average Pace akan dihitung otomatis dengan presisi.</i>"
        ];

        await sendMessage(chatId, lines.join("\n"), {
          inline_keyboard: [
            [
              {
                text: "❌ Batal",
                callback_data: roleForOverlay === "videographer" ? "menu_videografer" : "menu_runner"
              }
            ]
          ]
        });
        return res.status(200).json({ ok: true });
      }

      // --- Moderasi Laporan Komunitas langsung dari Bot Telegram ---
      if (data.startsWith("vg_kick_comm_")) {
        const reportId = Number(data.replace("vg_kick_comm_", ""));
        const { data: rep } = await supabase
          .from("community_reports")
          .select("*")
          .eq("id", reportId)
          .maybeSingle();

        if (!rep) {
          await answerCallback(cb.id, "Laporan tidak ditemukan.", true);
          return res.status(200).json({ ok: true });
        }

        const nowIso = new Date().toISOString();
        await Promise.all([
          supabase.from("runners").update({ community: "" }).eq("telegram_id", rep.reported_telegram_id),
          supabase.from("runner_profiles").update({ community: "", updated_at: nowIso }).eq("telegram_id", rep.reported_telegram_id),
          supabase
            .from("community_reports")
            .update({ status: "removed", resolved_at: nowIso })
            .eq("reported_telegram_id", rep.reported_telegram_id)
            .eq("status", "pending")
        ]);

        await sendMessage(
          rep.reported_telegram_id,
          `ℹ️ Status komunitas <b>${escapeHtml(rep.community)}</b> pada profil kamu telah dihapus oleh videografer/admin. Kamu tetap bisa melakukan live tracking seperti biasa.`
        );

        await answerCallback(cb.id, `🚫 ${rep.reported_name} dikeluarkan dari ${rep.community}.`, true);
        await sendMessage(
          chatId,
          `✅ <b>${escapeHtml(rep.reported_name)}</b> telah dikeluarkan dari komunitas <b>${escapeHtml(rep.community)}</b>.`
        );
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("vg_dismiss_comm_")) {
        const reportId = Number(data.replace("vg_dismiss_comm_", ""));
        await supabase
          .from("community_reports")
          .update({ status: "dismissed", resolved_at: new Date().toISOString() })
          .eq("id", reportId);
        await answerCallback(cb.id, "Laporan diabaikan.");
        await sendMessage(chatId, "✕ Laporan komunitas diabaikan.");
        return res.status(200).json({ ok: true });
      }

      // --- Pause / Resume / Continue Live Tracking Videografer ---
      if (data === "vg_pause_live") {
        const { data: vg } = await supabase
          .from("videographers")
          .select("*")
          .eq("telegram_id", telegramId)
          .maybeSingle();

        if (!vg || !vg.is_live) {
          await answerCallback(cb.id, "Live Tracking tidak aktif.");
          return res.status(200).json({ ok: true });
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const km = ((Number(vg.total_distance_m) || 0) / 1000).toFixed(2);
        const timeStr = formatSecondsHMS(calcActiveElapsedSec(vg, nowMs));

        const { data: updatedVg } = await upsertVideographer(supabase, telegramId, defaultName, {
          is_paused: true,
          paused_at: nowIso,
          live_updated_at: nowIso
        });

        await answerCallback(cb.id, "⏸️ Live Tracking di-pause.");
        await sendMessage(
          chatId,
          [
            "<b>⏸️ Live Tracking Videografer Di-Pause</b>",
            `📏 Jarak sementara: <b>${km} km</b> · ⏱️ Time: <b>${timeStr}</b>`,
            "",
            "Tekan <b>▶️ Lanjutkan Live</b> saat siap bergerak lagi."
          ].join("\n")
        );
        if (updatedVg) await sendVideographerWelcome(supabase, chatId, updatedVg, baseUrl);
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_resume_live") {
        const { data: vg } = await supabase
          .from("videographers")
          .select("*")
          .eq("telegram_id", telegramId)
          .maybeSingle();

        if (!vg || !vg.is_live) {
          await answerCallback(cb.id, "Live Tracking tidak aktif.");
          return res.status(200).json({ ok: true });
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const extraPauseSec =
          vg.is_paused && vg.paused_at
            ? Math.max(0, (nowMs - new Date(vg.paused_at).getTime()) / 1000)
            : 0;
        const nextTotalPaused = Number(vg.total_paused_sec || 0) + extraPauseSec;
        const liveExpired = Boolean(vg.live_expires_at) && new Date(vg.live_expires_at).getTime() <= nowMs;

        const { data: updatedVg } = await upsertVideographer(supabase, telegramId, defaultName, {
          is_paused: false,
          paused_at: null,
          total_paused_sec: nextTotalPaused,
          live_updated_at: nowIso
        });

        await touchLastTrackPoint(supabase, "vg_track_points", telegramId, nowIso);

        if (liveExpired || !vg.live_msg_id) {
          await setSession(supabase, telegramId, "videographer", "awaiting_vg_resume_live");
        } else {
          await setSession(supabase, telegramId, "videographer", "vg_just_resumed");
        }

        await answerCallback(cb.id, "▶️ Live Tracking dilanjutkan!");
        await sendMessage(
          chatId,
          liveExpired
            ? "▶️ <b>Tracking dilanjutkan!</b> Durasi Live Location sebelumnya sempat habis — kirim <b>Share My Live Location</b> baru agar jarak &amp; waktu langsung tersambung."
            : "▶️ <b>Live Tracking Videografer dilanjutkan!</b> Pencatatan jarak &amp; timer kembali berjalan."
        );
        if (updatedVg) await sendVideographerWelcome(supabase, chatId, updatedVg, baseUrl);
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_continue_last") {
        const { data: vg } = await supabase
          .from("videographers")
          .select("*")
          .eq("telegram_id", telegramId)
          .maybeSingle();
        const snap = vg?.last_run_snapshot;

        if (!snap || (Number(snap.total_distance_m || 0) <= 0 && Number(snap.elapsed_sec || 0) <= 0)) {
          await answerCallback(cb.id, "Belum ada riwayat tracking videografer untuk dilanjutkan.", true);
          return res.status(200).json({ ok: true });
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const elapsedSec = Math.max(0, Number(snap.elapsed_sec || 0));
        const totalDistM = Math.max(0, Number(snap.total_distance_m || 0));
        const syntheticStartIso = new Date(nowMs - elapsedSec * 1000).toISOString();
        const reusableLive = await findReusableLiveLocationForUser(supabase, telegramId, nowMs);
        const canReuseLive = Boolean(reusableLive);

        const { data: restoredVg } = await upsertVideographer(supabase, telegramId, defaultName, {
          is_live: true,
          lat: (canReuseLive ? reusableLive.last_lat : snap.last_lat) ?? null,
          lng: (canReuseLive ? reusableLive.last_lng : snap.last_lng) ?? null,
          total_distance_m: totalDistM,
          avg_pace_sec: Number(snap.avg_pace_sec || 0),
          started_at: syntheticStartIso,
          is_paused: !canReuseLive,
          paused_at: canReuseLive ? null : nowIso,
          total_paused_sec: 0,
          live_msg_id: canReuseLive ? reusableLive.session_msg_id : null,
          live_expires_at: canReuseLive ? reusableLive.live_expires_at || null : null,
          live_updated_at: nowIso
        });

        await supabase.from("vg_track_points").delete().eq("telegram_id", telegramId);
        if (Array.isArray(snap.track_points) && snap.track_points.length > 0) {
          const rows = snap.track_points.slice(-400).map((pt) => ({
            telegram_id: telegramId,
            lat: Number(pt[0]),
            lng: Number(pt[1]),
            recorded_at: nowIso
          }));
          await supabase.from("vg_track_points").insert(rows);
        }

        const km = (totalDistM / 1000).toFixed(2);
        const timeStr = formatSecondsHMS(elapsedSec);

        if (canReuseLive && restoredVg) {
          await setSession(supabase, telegramId, "videographer", "vg_just_resumed");
          const [{ auth }, { data: spots }] = await Promise.all([
            ensureVideographerAuth(supabase, telegramId),
            supabase.from("videographer_spots").select("id").eq("telegram_id", telegramId)
          ]);
          await answerCallback(cb.id, "▶️ Live Tracking Videografer langsung dilanjutkan!");
          await sendMessage(
            chatId,
            [
              "<b>▶️ Live Tracking Videografer Langsung Dilanjutkan!</b>",
              `📏 Menyambung dari jarak: <b>${km} km</b> · ⏱️ Time: <b>${timeStr}</b>`,
              "",
              "⚡ <b>Live Location kamu sebelumnya otomatis tersambung</b> — tidak perlu kirim Live Location ulang!",
              "<i>(Jika Live Location sebelumnya sudah sempat kamu Stop Sharing manual, cukup kirim Share My Live Location baru dan jarak/waktu tetap tersambung.)</i>"
            ].join("\n"),
            getVideographerMenu(restoredVg, auth, spots?.length || 0, baseUrl)
          );
          return res.status(200).json({ ok: true });
        }

        await setSession(supabase, telegramId, "videographer", "awaiting_vg_resume_live");
        await answerCallback(cb.id, "▶️ Siap melanjutkan! Kirim Share My Live Location baru.");

        await sendMessage(
          chatId,
          [
            "<b>▶️ Siap Melanjutkan Live Tracking Videografer!</b>",
            `📏 Jarak tersimpan: <b>${km} km</b> · ⏱️ Time: <b>${timeStr}</b>`,
            "",
            "Sekarang kirim <b>Share My Live Location</b> baru — jarak, waktu, dan rute kamu otomatis tersambung!"
          ].join("\n"),
          { inline_keyboard: [[{ text: "🛑 Batal & Menu", callback_data: "vg_stop_live" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      // --- Menu Rute GPX / FIT Videografer ---
      if (data === "vg_routes_menu") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "");
        const { data: routes, error: rErr } = await supabase
          .from("event_routes")
          .select("id, name, distance_m, is_active")
          .order("id", { ascending: false })
          .limit(15);

        if (rErr) {
          await notifyDbError(chatId, "membaca daftar rute GPX/FIT", rErr);
          return res.status(200).json({ ok: true });
        }

        const lines = ["<b>🗺️ Rute Lari Resmi (GPX / FIT)</b>", ""];
        const keyboard = [
          [{ text: "➕ Upload File Rute (.GPX / .FIT)", callback_data: "vg_add_route" }]
        ];

        if (!routes || routes.length === 0) {
          lines.push("Belum ada rute GPX/FIT yang diunggah.");
          lines.push("Unggah file rute agar jalur lari &amp; penanda tiap KM tampil di peta pelari dan videografer!");
        } else {
          routes.forEach((rt, idx) => {
            const km = ((Number(rt.distance_m) || 0) / 1000).toFixed(2);
            lines.push(`${idx + 1}. <b>${escapeHtml(rt.name)}</b> (${km} km) ${rt.is_active ? "🟢" : "⚪"}`);
            keyboard.push([
              { text: `🗑️ Hapus: ${rt.name.slice(0, 26)}`, callback_data: `vg_del_route_${rt.id}` }
            ]);
          });
        }

        keyboard.push([{ text: "⬅️ Menu Videografer", callback_data: "menu_videografer" }]);
        await sendMessage(chatId, lines.join("\n"), { inline_keyboard: keyboard });
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_add_route") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "awaiting_vg_route");
        await sendMessage(
          chatId,
          [
            "<b>🗺️ Upload Rute Lari (.GPX / .FIT)</b>",
            "",
            "Kirim file <b>.GPX</b> atau <b>.FIT</b> langsung ke chat ini (📎 → File). Boleh sekalian isi <b>caption</b> untuk nama rute (contoh: <code>Rute 10K CFD Sudirman</code>).",
            "",
            "Rute beserta penanda <b>Start, Finish, dan KM 1, KM 2...</b> akan otomatis tampil di peta pelari dan videografer!"
          ].join("\n"),
          { inline_keyboard: [[{ text: "❌ Batal", callback_data: "vg_routes_menu" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("vg_del_route_")) {
        const routeId = Number(data.replace("vg_del_route_", ""));
        if (routeId) {
          await supabase.from("event_routes").delete().eq("id", routeId);
        }
        await answerCallback(cb.id, "🗑️ Rute dihapus dari peta.");
        const { data: vg } = await upsertVideographer(supabase, telegramId, defaultName, {});
        if (vg) await sendVideographerWelcome(supabase, chatId, vg, baseUrl);
        return res.status(200).json({ ok: true });
      }

      // Pilihan saat VG kirim file GPX/FIT langsung tanpa pilih menu dulu
      if (data === "vg_doc_route" || data === "vg_doc_overlay") {
        await answerCallback(cb.id, "⏳ Memproses file GPX/FIT...");
        const rawState = String(session.bot_state || "");
        if (!rawState.startsWith("pending_doc|")) {
          await sendMessage(chatId, "⚠️ Sesi file sudah kedaluwarsa. Silakan kirim ulang file .GPX / .FIT kamu.");
          return res.status(200).json({ ok: true });
        }

        const parts = rawState.split("|");
        const fileId = parts[1];
        const fileName = parts[2] || "activity.gpx";
        const caption = parts.slice(3).join("|").trim();

        try {
          const buf = await downloadTelegramFileBuffer(fileId);
          const parsed = await parseActivityFile(buf, fileName);

          await setSession(supabase, telegramId, "videographer", "");

          if (data === "vg_doc_route") {
            const saved = await saveEventRouteFromParsed(supabase, telegramId, parsed, caption);
            const km = ((Number(saved.distance_m) || 0) / 1000).toFixed(2);
            const kmCount = Array.isArray(saved.km_markers) ? saved.km_markers.length : 0;
            await sendMessage(
              chatId,
              [
                "✅ <b>Rute GPX/FIT Berhasil Dipasang di Peta!</b>",
                `• <b>Nama Rute:</b> ${escapeHtml(saved.name)}`,
                `• <b>Total Jarak:</b> ${km} km`,
                `• <b>Penanda KM:</b> ${kmCount} titik KM otomatis terpasang`,
                "",
                "Rute sudah langsung tampil realtime di peta pelari &amp; videografer!"
              ].join("\n")
            );
          } else {
            const { data: vg } = await supabase
              .from("videographers")
              .select("*")
              .eq("telegram_id", telegramId)
              .maybeSingle();
            await sendCorrectedOverlayFromActivity(chatId, "videographer", vg, parsed, defaultName);
          }

          const { data: vgNow } = await upsertVideographer(supabase, telegramId, defaultName, {});
          if (vgNow) await sendVideographerWelcome(supabase, chatId, vgNow, baseUrl);
        } catch (err) {
          await setSession(supabase, telegramId, "videographer", "");
          await sendMessage(chatId, `⚠️ Gagal memproses file: <code>${escapeHtml(err?.message || "Error")}</code>`);
        }
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_stop_live") {
        await handleStopVideographerLive(supabase, telegramId, chatId, defaultName, baseUrl, cb.id, false);
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_add_spot") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "awaiting_stay");
        await sendMessage(
          chatId,
          [
            "<b>📍 Tambah Titik Stay Videografer</b>",
            "Kamu bisa menambahkan lebih dari 1 titik stay:",
            "",
            "1. <b>Share link Google Maps langsung</b> (contoh: <code>https://maps.app.goo.gl/xxxx KM 5</code>)",
            "2. Atau ketik: <code>/stay https://maps.app.goo.gl/xxxx Spot Finish</code>",
            "3. Atau ketik koordinat: <code>/stay -6.2088, 106.8456 KM 5 Bundaran HI</code>",
            "4. Atau kirim <b>Location Pin</b> biasa (📎 → Location → Send Selected Location)"
          ].join("\n"),
          { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_videografer" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_list_spots") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "");
        const { data: spots, error: sErr } = await supabase
          .from("videographer_spots")
          .select("*")
          .eq("telegram_id", telegramId)
          .order("id", { ascending: true });

        if (sErr) {
          await notifyDbError(chatId, "membaca titik stay", sErr);
          return res.status(200).json({ ok: true });
        }

        if (!spots || spots.length === 0) {
          const { data: vg } = await upsertVideographer(supabase, telegramId, defaultName, {});
          const { auth } = await ensureVideographerAuth(supabase, telegramId);
          await sendMessage(chatId, "Belum ada titik stay yang tersimpan.", getVideographerMenu(vg, auth, 0, baseUrl));
          return res.status(200).json({ ok: true });
        }

        const lines = ["<b>📋 Daftar Titik Stay Kamu:</b>", ""];
        const keyboard = [];
        spots.forEach((sp, idx) => {
          lines.push(
            `${idx + 1}. <b>${escapeHtml(sp.label)}</b> (<code>${sp.lat.toFixed(5)}, ${sp.lng.toFixed(5)}</code>)`
          );
          keyboard.push([
            { text: `🗑️ Hapus: ${sp.label.slice(0, 28)}`, callback_data: `vg_del_spot_${sp.id}` }
          ]);
        });
        keyboard.push([{ text: "📍 Tambah Titik Lagi", callback_data: "vg_add_spot" }]);
        keyboard.push([{ text: "⬅️ Menu Videografer", callback_data: "menu_videografer" }]);

        await sendMessage(chatId, lines.join("\n"), { inline_keyboard: keyboard });
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("vg_del_spot_")) {
        const spotId = Number(data.replace("vg_del_spot_", ""));
        if (spotId) {
          await supabase
            .from("videographer_spots")
            .delete()
            .eq("id", spotId)
            .eq("telegram_id", telegramId);
        }
        await setSession(supabase, telegramId, "videographer", "");
        await answerCallback(cb.id, "🗑️ Titik stay dihapus.");
        const { data: vg } = await upsertVideographer(supabase, telegramId, defaultName, {});
        if (vg) await sendVideographerWelcome(supabase, chatId, vg, baseUrl);
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_set_name") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "awaiting_vg_name");
        await sendMessage(
          chatId,
          "<b>📝 Ubah Nama Videografer</b>\nKetik nama tampilan videografer yang ingin ditampilkan di peta (misal: <code>Wans Visual - Cam 1</code>):",
          { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_videografer" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_set_outfit") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "awaiting_vg_outfit");
        await sendMessage(
          chatId,
          [
            "<b>👕 Update Ciri Outfit & Foto Videografer</b>",
            "",
            "Kirim <b>Foto Outfit</b> kamu (boleh sekalian isi caption ciri-ciri outfit), <i>atau</i> ketik deskripsi ciri-ciri outfit & gear kamu di chat ini.",
            "",
            "<i>Contoh: Kaos hitam wans_visual, topi krem, kamera Sony + tripod</i>"
          ].join("\n"),
          { inline_keyboard: [[{ text: "✅ Selesai / Kembali", callback_data: "menu_videografer" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_share_preview") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "awaiting_preview_link");

        const todayWib = getWibDateStr();
        const { data: logs } = await supabase
          .from("daily_logs")
          .select("telegram_id, runner_met_choice, vg_marked_met, has_tracked")
          .eq("run_date", todayWib)
          .eq("has_tracked", true);

        const eligibleCount = (logs || []).filter(
          (l) => l.runner_met_choice === "yes" || (l.runner_met_choice == null && l.vg_marked_met)
        ).length;

        await sendMessage(
          chatId,
          [
            "<b>📸 Share Preview Link Google Foto</b>",
            "",
            `📊 Pelari hari ini (${todayWib}) yang sudah tercatat bertemu: <b>${eligibleCount} orang</b>.`,
            "",
            "Kirim <b>link Google Foto</b> (boleh sekalian tambahan pesan di belakangnya), contoh:",
            "<code>https://photos.app.goo.gl/contoh123 Preview lari pagi ini sudah ready ya!</code>",
            "",
            "<i>Pelari yang memilih <b>Ya, Ketemu Videografer</b> (atau yang kamu centang di website) dan tercatat tracking hari ini akan otomatis menerima pesan ini.</i>"
          ].join("\n"),
          { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_videografer" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      await answerCallback(cb.id);
      return res.status(200).json({ ok: true });
    }

    // =========================================================================
    // 2. PESAN (MESSAGE / EDITED_MESSAGE)
    // =========================================================================
    const msg = update.message || update.edited_message;
    const isEdited = Boolean(update.edited_message);
    if (!msg || !msg.from) return res.status(200).json({ ok: true });

    const telegramId = msg.from.id;
    const chatId = msg.chat?.id || telegramId;
    const defaultName = getDefaultName(msg.from);

    const session = await getSession(supabase, telegramId);
    const currentRole = session.role || "runner";
    const currentState = session.bot_state || "";

    // -------------------------------------------------------------------------
    // A. PERINTAH SLASH & TEKS
    // -------------------------------------------------------------------------
    if (!isEdited && typeof msg.text === "string") {
      const text = msg.text.trim();

      // Mode Videografer (Daftar PIN 6 digit dulu jika belum punya)
      if (/^\/start\s+videografer\b/i.test(text) || /^\/videografer\b/i.test(text)) {
        await setSession(supabase, telegramId, "videographer", "");
        const { data: vg, error: vgErr } = await upsertVideographer(supabase, telegramId, defaultName, {});
        if (vgErr) {
          await notifyDbError(chatId, "membuka mode videografer", vgErr);
          return res.status(200).json({ ok: true });
        }
        await sendVideographerWelcome(supabase, chatId, vg, baseUrl);
        return res.status(200).json({ ok: true });
      }

      // Mode Pelari -> langsung masukkan pelari ke List Pelari website walau belum live loc
      if (/^\/(start|help)\b/i.test(text)) {
        await setSession(supabase, telegramId, "runner", "");
        await ensureRunnerInList(supabase, telegramId, defaultName);
        await sendRunnerWelcome(supabase, chatId, telegramId, baseUrl);
        return res.status(200).json({ ok: true });
      }

      // Shortcut /standby on | /standby off
      if (/^\/standby\b/i.test(text)) {
        const arg = text.replace(/^\/standby\s*/i, "").trim().toLowerCase();
        await setSession(supabase, telegramId, "videographer", "");
        const { data: vg, error: vgErr } = await upsertVideographer(supabase, telegramId, defaultName, {});
        if (vgErr) {
          await notifyDbError(chatId, "mengakses menu standby", vgErr);
          return res.status(200).json({ ok: true });
        }
        if (arg === "on" || arg === "off") {
          const nextStb = arg === "on";
          const { data: updatedVg } = await upsertVideographer(supabase, telegramId, defaultName, {
            is_standby: nextStb,
            standby_updated_at: new Date().toISOString()
          });
          await sendMessage(
            chatId,
            nextStb ? "🟢 <b>Status Standby Videografer: ON</b>" : "⚪ <b>Status Standby Videografer: OFF</b>"
          );
          await sendVideographerWelcome(supabase, chatId, updatedVg || vg, baseUrl);
        } else {
          await sendMessage(
            chatId,
            `<b>⚡ Menu Status Standby Videografer</b>\nStatus saat ini: <b>${vg.is_standby ? "🟢 STANDBY ON" : "⚪ STANDBY OFF"}</b>`,
            getVideographerStandbyMenu(Boolean(vg.is_standby))
          );
        }
        return res.status(200).json({ ok: true });
      }

      // /stay link_gmaps / koordinat
      if (/^\/stay\b/i.test(text)) {
        const arg = text.replace(/^\/stay\s*/i, "").trim();
        const parsed = await resolveCoordsAndLabel(arg);
        if (!parsed) {
          await setSession(supabase, telegramId, "videographer", "awaiting_stay");
          const { data: vg } = await upsertVideographer(supabase, telegramId, defaultName, {});
          const { auth } = await ensureVideographerAuth(supabase, telegramId);
          await sendMessage(
            chatId,
            [
              "⚠️ Link Google Maps / koordinat belum terbaca.",
              "Contoh penggunaan:",
              "• <code>/stay https://maps.app.goo.gl/xxxx KM 5</code>",
              "• <code>/stay -6.2088, 106.8456 KM 5 Bundaran HI</code>"
            ].join("\n"),
            getVideographerMenu(vg, auth, 0, baseUrl)
          );
          return res.status(200).json({ ok: true });
        }

        await addVideographerSpot(
          supabase,
          telegramId,
          defaultName,
          chatId,
          parsed.lat,
          parsed.lng,
          parsed.label,
          baseUrl
        );
        return res.status(200).json({ ok: true });
      }

      // /stop
      if (/^\/stop\b/i.test(text)) {
        if (currentRole === "videographer") {
          await handleStopVideographerLive(supabase, telegramId, chatId, defaultName, baseUrl, null, false);
        } else {
          await handleStopRunnerTracking(supabase, telegramId, chatId, null, false, baseUrl);
        }
        return res.status(200).json({ ok: true });
      }

      // /nama (shortcut pelari)
      if (/^\/(nama|setname)\b/i.test(text)) {
        const arg = text.replace(/^\/(nama|setname)\s*/i, "").trim();
        const parsed = parseProfileInput(arg);
        if (!parsed || !parsed.name) {
          await sendMessage(chatId, "Contoh format:\n<code>/nama Wahyu | 1042 | 10K</code>");
          return res.status(200).json({ ok: true });
        }

        const patch = { name: parsed.name };
        if (parsed.bib !== null) patch.bib = parsed.bib;
        if (parsed.category !== null) patch.category = parsed.category;

        const { profile, activeRunner, error } = await upsertRunnerProfile(supabase, telegramId, defaultName, patch);
        if (error) {
          await notifyDbError(chatId, "menyimpan nama & BIB", error);
          return res.status(200).json({ ok: true });
        }

        await setSession(supabase, telegramId, "runner", "");
        await sendMessage(
          chatId,
          `✅ Profil diperbarui: <b>${escapeHtml(profile.name)}</b>${profile.bib ? ` (#${escapeHtml(profile.bib)})` : ""}${profile.category ? ` · ${escapeHtml(profile.category)}` : ""}.`,
          getRunnerMenu(profile, activeRunner, baseUrl, telegramId)
        );
        return res.status(200).json({ ok: true });
      }

      // /reset
      if (/^\/reset\b/i.test(text)) {
        const activeRunner = await getActiveRunner(supabase, telegramId);
        const profile = await getRunnerProfile(supabase, telegramId);
        if (activeRunner) {
          const nowIso = new Date().toISOString();
          await supabase.from("track_points").delete().eq("telegram_id", telegramId);
          await supabase
            .from("runners")
            .update({
              total_distance_m: 0,
              avg_pace_sec: 0,
              started_at: nowIso,
              is_paused: false,
              paused_at: null,
              total_paused_sec: 0,
              updated_at: nowIso
            })
            .eq("telegram_id", telegramId);

          if (activeRunner.lat != null && activeRunner.lng != null) {
            await supabase.from("track_points").insert({
              telegram_id: telegramId,
              lat: activeRunner.lat,
              lng: activeRunner.lng,
              recorded_at: nowIso
            });
          }

          await sendMessage(
            chatId,
            "🔄 Jarak, garis rute, dan Average Pace direset ke 0.",
            getRunnerMenu(profile, true, baseUrl, telegramId)
          );
        } else {
          await sendMessage(
            chatId,
            "Belum ada sesi live tracking aktif.",
            getRunnerMenu(profile, false, baseUrl, telegramId)
          );
        }
        return res.status(200).json({ ok: true });
      }

      // --- Balasan teks input manual Overlay (berlaku untuk Pelari maupun Videografer) ---
      if (currentState.startsWith("awaiting_manual_overlay|")) {
        const defaultDist = Number(currentState.split("|")[1]) || 0;
        const parsedManual = parseManualOverlayInput(text, defaultDist);
        if (!parsedManual) {
          await sendMessage(
            chatId,
            [
              "⚠️ Format belum terbaca.",
              "Ketik seperti: <code>5.02 | 00:28:15</code> atau <code>10.00 | 54:12</code>" +
                (defaultDist > 0 ? ` (atau cukup <code>00:28:15</code> untuk jarak ${defaultDist.toFixed(2)} km)` : "")
            ].join("\n")
          );
          return res.status(200).json({ ok: true });
        }

        const roleForOverlay = currentRole === "videographer" ? "videographer" : "runner";
        await setSession(supabase, telegramId, roleForOverlay, "");

        const profileObj =
          roleForOverlay === "videographer"
            ? (await supabase.from("videographers").select("*").eq("telegram_id", telegramId).maybeSingle()).data
            : await getRunnerProfile(supabase, telegramId);

        await sendDirectOverlayPng(
          chatId,
          roleForOverlay,
          profileObj,
          parsedManual.distKmNum,
          parsedManual.timeSec,
          "Manual",
          "Manual",
          defaultName
        );

        if (roleForOverlay === "videographer" && profileObj) {
          await sendVideographerWelcome(supabase, chatId, profileObj, baseUrl);
        } else {
          await sendRunnerWelcome(supabase, chatId, telegramId, baseUrl);
        }
        return res.status(200).json({ ok: true });
      }

      // --- Balasan teks sesuai ROLE & STATE ---
      if (currentRole === "videographer") {
        // Proses pendaftaran / ubah PIN 6 digit videografer
        if (currentState === "awaiting_vg_pin") {
          const pin = text.replace(/\s+/g, "");
          if (!/^\d{6}$/.test(pin)) {
            await sendMessage(
              chatId,
              "⚠️ PIN harus tepat <b>6 digit angka</b> tanpa huruf atau simbol (contoh: <code>270603</code>). Silakan ketik ulang:"
            );
            return res.status(200).json({ ok: true });
          }

          // Pastikan PIN tidak dipakai videografer lain agar login 6 digit selalu akurat
          const { data: conflict } = await supabase
            .from("videographer_auth")
            .select("telegram_id")
            .eq("login_pin", pin)
            .neq("telegram_id", telegramId)
            .maybeSingle();

          if (conflict) {
            await sendMessage(
              chatId,
              "⚠️ PIN 6 digit tersebut sudah dipakai videografer lain. Silakan pilih kombinasi <b>6 digit angka lain</b>:"
            );
            return res.status(200).json({ ok: true });
          }

          const { data: vg, error: vgErr } = await upsertVideographer(supabase, telegramId, defaultName, {
            profile_completed: true
          });
          if (vgErr) {
            await notifyDbError(chatId, "mendaftarkan videografer", vgErr);
            return res.status(200).json({ ok: true });
          }

          const { auth: existingAuth, error: authErr } = await ensureVideographerAuth(supabase, telegramId);
          if (authErr) {
            await notifyDbError(chatId, "membuat akses videografer", authErr);
            return res.status(200).json({ ok: true });
          }

          const token = existingAuth?.access_token || generateAccessToken();
          const { error: pinErr } = await supabase
            .from("videographer_auth")
            .upsert(
              {
                telegram_id: telegramId,
                login_pin: pin,
                access_token: token,
                updated_at: new Date().toISOString()
              },
              { onConflict: "telegram_id" }
            );

          if (pinErr) {
            await notifyDbError(chatId, "menyimpan PIN 6 digit", pinErr);
            return res.status(200).json({ ok: true });
          }

          await setSession(supabase, telegramId, "videographer", "");
          await sendMessage(
            chatId,
            [
              "✅ <b>Pendaftaran Videografer & PIN Berhasil!</b>",
              `• <b>PIN Login Website:</b> <code>${pin}</code>`,
              "",
              "Kamu bisa login lewat website langsung memakai PIN tersebut, <b>atau langsung klik tombol Buka Web Videografer di bawah tanpa perlu login ulang!</b>"
            ].join("\n")
          );
          await sendVideographerWelcome(supabase, chatId, vg, baseUrl);
          return res.status(200).json({ ok: true });
        }

        if (currentState === "awaiting_preview_link") {
          const parsedLink = extractUrlAndNote(text);
          if (!parsedLink) {
            await sendMessage(
              chatId,
              "⚠️ Link tidak terbaca. Pastikan menyertakan alamat lengkap diawali <code>https://</code> (contoh: <code>https://photos.app.goo.gl/xxxx</code>).",
              { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_videografer" }]] }
            );
            return res.status(200).json({ ok: true });
          }

          const todayWib = getWibDateStr();
          const normKey = parsedLink.url.trim().toLowerCase().replace(/\/+$/, "");
          const { data: existingLinks } = await supabase
            .from("preview_links")
            .select("*")
            .order("id", { ascending: false })
            .limit(80);
          const dupRow = (existingLinks || []).find(
            (r) => String(r.url || "").trim().toLowerCase().replace(/\/+$/, "") === normKey
          );

          let savedLink = null;
          let linkErr = null;
          if (dupRow) {
            const resUpd = await supabase
              .from("preview_links")
              .update({
                run_date: todayWib,
                videographer_id: telegramId,
                url: parsedLink.url,
                note: parsedLink.note || dupRow.note || ""
              })
              .eq("id", dupRow.id)
              .select()
              .maybeSingle();
            savedLink = resUpd.data;
            linkErr = resUpd.error;
          } else {
            const resIns = await supabase
              .from("preview_links")
              .insert({
                run_date: todayWib,
                videographer_id: telegramId,
                url: parsedLink.url,
                note: parsedLink.note
              })
              .select()
              .maybeSingle();
            savedLink = resIns.data;
            linkErr = resIns.error;
          }

          if (linkErr) {
            await notifyDbError(chatId, "menyimpan link preview Google Foto", linkErr);
            return res.status(200).json({ ok: true });
          }

          const { data: logs } = await supabase
            .from("daily_logs")
            .select("*")
            .eq("run_date", todayWib)
            .eq("has_tracked", true);

          const recipients = (logs || []).filter(
            (l) => l.runner_met_choice === "yes" || (l.runner_met_choice == null && l.vg_marked_met)
          );

          const socialLinksBcast = await getSocialLinks(supabase);
          let successCount = 0;
          for (const rec of recipients) {
            const targetChat = rec.chat_id || rec.telegram_id;
            const recBibUrl = buildSearchBibWebUrl(baseUrl, rec.telegram_id, rec.bib || "");
            const sent = await deliverPreviewLinkToRunner(targetChat, savedLink, socialLinksBcast, recBibUrl);
            if (sent) {
              successCount += 1;
              await supabase
                .from("daily_logs")
                .update({ last_link_sent_id: savedLink.id })
                .eq("run_date", todayWib)
                .eq("telegram_id", rec.telegram_id);
            }
          }

          await setSession(supabase, telegramId, "videographer", "");
          const [{ data: vg }, { auth }, { data: spots }] = await Promise.all([
            upsertVideographer(supabase, telegramId, defaultName, {}),
            ensureVideographerAuth(supabase, telegramId),
            supabase.from("videographer_spots").select("id").eq("telegram_id", telegramId)
          ]);

          await sendMessage(
            chatId,
            [
              "✅ <b>Link Preview Google Foto Tersimpan!</b>",
              `• <b>URL:</b> ${escapeHtml(savedLink.url)}`,
              `• <b>Terkirim langsung ke:</b> ${successCount} pelari yang sudah konfirmasi bertemu hari ini`,
              "",
              "<i>Pelari lain yang tercatat tracking hari ini dan baru menekan <b>Ya, Ketemu Videografer</b> nanti juga akan otomatis menerima link ini.</i>"
            ].join("\n"),
            getVideographerMenu(vg, auth, spots?.length || 0, baseUrl)
          );
          return res.status(200).json({ ok: true });
        }

        if (currentState === "awaiting_stay") {
          const parsed = await resolveCoordsAndLabel(text);
          if (!parsed) {
            await sendMessage(
              chatId,
              "⚠️ Lokasi tidak terbaca. Tempel <b>share link Google Maps</b> (contoh: <code>https://maps.app.goo.gl/xxxx KM 5</code>), koordinat (<code>-6.2088, 106.8456 Spot KM 5</code>), atau kirim <b>Location Pin</b> langsung.",
              { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_videografer" }]] }
            );
            return res.status(200).json({ ok: true });
          }
          await addVideographerSpot(
            supabase,
            telegramId,
            defaultName,
            chatId,
            parsed.lat,
            parsed.lng,
            parsed.label,
            baseUrl
          );
          return res.status(200).json({ ok: true });
        }

        if (currentState === "awaiting_vg_name") {
          const newName = text.slice(0, 50);
          const { data: vg, error } = await upsertVideographer(supabase, telegramId, defaultName, {
            name: newName,
            profile_completed: true
          });
          if (error) {
            await notifyDbError(chatId, "menyimpan nama videografer", error);
            return res.status(200).json({ ok: true });
          }
          await setSession(supabase, telegramId, "videographer", "");
          const [{ auth }, { data: spots }] = await Promise.all([
            ensureVideographerAuth(supabase, telegramId),
            supabase.from("videographer_spots").select("id").eq("telegram_id", telegramId)
          ]);
          await sendMessage(
            chatId,
            `✅ Nama videografer diubah menjadi <b>${escapeHtml(newName)}</b>.`,
            getVideographerMenu(vg, auth, spots?.length || 0, baseUrl)
          );
          return res.status(200).json({ ok: true });
        }

        if (currentState === "awaiting_vg_outfit") {
          const { error } = await upsertVideographer(supabase, telegramId, defaultName, {
            outfit_desc: text.slice(0, 300),
            profile_completed: true
          });
          if (error) {
            await notifyDbError(chatId, "menyimpan ciri outfit videografer", error);
            return res.status(200).json({ ok: true });
          }
          await setSession(supabase, telegramId, "videographer", "awaiting_vg_outfit");
          await sendMessage(
            chatId,
            `✅ Ciri outfit videografer disimpan:\n<i>"${escapeHtml(text.slice(0, 300))}"</i>\n\nJika ingin melampirkan <b>foto outfit</b>, langsung kirim fotonya sekarang — atau tekan tombol selesai di bawah.`,
            { inline_keyboard: [[{ text: "✅ Selesai & Menu Videografer", callback_data: "menu_videografer" }]] }
          );
          return res.status(200).json({ ok: true });
        }

        const maybeCoords = await resolveCoordsAndLabel(text);
        if (maybeCoords) {
          await addVideographerSpot(
            supabase,
            telegramId,
            defaultName,
            chatId,
            maybeCoords.lat,
            maybeCoords.lng,
            maybeCoords.label,
            baseUrl
          );
          return res.status(200).json({ ok: true });
        }

        const { data: vg } = await upsertVideographer(supabase, telegramId, defaultName, {});
        if (vg) await sendVideographerWelcome(supabase, chatId, vg, baseUrl);
        return res.status(200).json({ ok: true });
      }

      // --- Role Pelari ---
      if (currentState === "awaiting_runner_pin") {
        const pin = text.replace(/\s+/g, "");
        if (!/^\d{6}$/.test(pin)) {
          await sendMessage(
            chatId,
            "⚠️ PIN harus tepat <b>6 digit angka</b> tanpa huruf atau simbol (contoh: <code>270603</code>). Silakan ketik ulang:",
            { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_runner" }]] }
          );
          return res.status(200).json({ ok: true });
        }

        const conflict = await findRunnerProfileByPin(supabase, pin, telegramId);
        if (conflict) {
          await sendMessage(
            chatId,
            "⚠️ PIN 6 digit tersebut sudah dipakai pelari lain. Silakan pilih kombinasi <b>6 digit angka lain</b>:",
            { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_runner" }]] }
          );
          return res.status(200).json({ ok: true });
        }

        const nowIso = new Date().toISOString();
        const existingProf = await getRunnerProfile(supabase, telegramId);
        const prevSnap = parseSnapshotObj(existingProf?.last_run_snapshot);
        const nextSnap = { ...prevSnap, web_pin: pin };

        let { profile, activeRunner, error } = await upsertRunnerProfile(supabase, telegramId, defaultName, {
          last_run_snapshot: nextSnap,
          updated_at: nowIso
        });
        if (error) {
          await notifyDbError(chatId, "menyimpan PIN login web pelari", error);
          return res.status(200).json({ ok: true });
        }

        // Verifikasi ganda agar PIN 100% tersimpan di kolom last_run_snapshot Supabase
        const savedSnap = parseSnapshotObj(profile?.last_run_snapshot);
        if (String(savedSnap.web_pin || "") !== pin) {
          const { data: forcedProf, error: forceErr } = await supabase
            .from("runner_profiles")
            .update({ last_run_snapshot: nextSnap, updated_at: nowIso })
            .eq("telegram_id", telegramId)
            .select()
            .maybeSingle();
          if (forceErr) {
            await notifyDbError(chatId, "sinkronisasi PIN login web pelari", forceErr);
            return res.status(200).json({ ok: true });
          }
          if (forcedProf) profile = forcedProf;
        }

        await setSession(supabase, telegramId, "runner", "");
        await sendMessage(
          chatId,
          [
            "✅ <b>PIN Login Web Pelari Berhasil Disimpan!</b>",
            "",
            `• <b>PIN 6 Digit Kamu:</b> <code>${escapeHtml(pin)}</code>`,
            `• <b>Link Web Langsung:</b> ${escapeHtml(baseUrl)}`,
            "",
            "Sekarang kamu bisa buka website langsung → ketuk <b>🏃 Runners</b> → pilih <b>🔐 Login Pakai PIN</b> untuk masuk tanpa buka Telegram!"
          ].join("\n"),
          getRunnerMenu(profile, activeRunner, baseUrl, telegramId)
        );
        return res.status(200).json({ ok: true });
      }

      if (currentState === "awaiting_profile") {
        const parsed = parseProfileInput(text);
        if (!parsed || !parsed.name) {
          await sendMessage(chatId, "Ketik data dengan format: <code>Nama | No BIB | Kategori</code>");
          return res.status(200).json({ ok: true });
        }

        const patch = { name: parsed.name };
        if (parsed.bib !== null) patch.bib = parsed.bib;
        if (parsed.category !== null) patch.category = parsed.category;

        const { profile, activeRunner, error } = await upsertRunnerProfile(supabase, telegramId, defaultName, patch);
        if (error) {
          await notifyDbError(chatId, "menyimpan profil pelari", error);
          return res.status(200).json({ ok: true });
        }

        await setSession(supabase, telegramId, "runner", "");
        const summary = [
          "✅ <b>Data Pelari Berhasil Disimpan!</b>",
          `• <b>Nama:</b> ${escapeHtml(profile.name)}`,
          `• <b>No BIB:</b> ${profile.bib ? `#${escapeHtml(profile.bib)}` : "-"}`,
          `• <b>Kategori:</b> ${escapeHtml(profile.category || "-")}`,
          `• <b>Komunitas:</b> ${escapeHtml(profile.community || "Belum diisi")}`,
          "",
          "Ingin mengisi komunitas juga supaya bisa melihat pelari satu komunitas di peta?"
        ].join("\n");

        const kb = [
          [{ text: "🤝 Pilih / Isi Komunitas", callback_data: "runner_set_community" }],
          ...getRunnerMenu(profile, activeRunner, baseUrl, telegramId).inline_keyboard
        ];

        await sendMessage(chatId, summary, { inline_keyboard: kb });
        return res.status(200).json({ ok: true });
      }

      if (currentState === "awaiting_community") {
        const cleaned = text === "-" ? "" : text.trim().slice(0, 50);
        const { profile, activeRunner, error } = await upsertRunnerProfile(supabase, telegramId, defaultName, {
          community: cleaned
        });
        if (error) {
          await notifyDbError(chatId, "menyimpan komunitas", error);
          return res.status(200).json({ ok: true });
        }

        await setSession(supabase, telegramId, "runner", "");
        await sendMessage(
          chatId,
          cleaned
            ? `✅ Komunitas kamu disimpan: <b>${escapeHtml(cleaned)}</b>.\nKamu sekarang bisa melihat pelari lain dari komunitas <b>${escapeHtml(cleaned)}</b> di Web Tracking!`
            : "✅ Komunitas dikosongkan.",
          getRunnerMenu(profile, activeRunner, baseUrl, telegramId)
        );
        return res.status(200).json({ ok: true });
      }

      if (currentState === "awaiting_outfit") {
        const { error } = await upsertRunnerProfile(supabase, telegramId, defaultName, {
          outfit_desc: text.slice(0, 300)
        });
        if (error) {
          await notifyDbError(chatId, "menyimpan ciri outfit pelari", error);
          return res.status(200).json({ ok: true });
        }

        await setSession(supabase, telegramId, "runner", "awaiting_outfit");
        await sendMessage(
          chatId,
          `✅ <b>Ciri outfit kamu disimpan:</b>\n<i>"${escapeHtml(text.slice(0, 300))}"</i>\n\nKalau mau tambah <b>foto outfit</b>, langsung kirim fotonya sekarang — atau tekan selesai.`,
          { inline_keyboard: [[{ text: "✅ Selesai & Kembali ke Menu", callback_data: "menu_runner" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      await sendRunnerWelcome(supabase, chatId, telegramId, baseUrl);
      return res.status(200).json({ ok: true });
    }

    // -------------------------------------------------------------------------
    // B. FOTO
    // -------------------------------------------------------------------------
    if (!isEdited && Array.isArray(msg.photo) && msg.photo.length > 0) {
      const largestPhoto = msg.photo[msg.photo.length - 1];
      const fileId = largestPhoto.file_id;
      const caption = (msg.caption || "").trim().slice(0, 300);

      if (currentRole === "videographer") {
        const patch = { outfit_photo_id: fileId, profile_completed: true };
        if (caption) patch.outfit_desc = caption;

        const { data: vg, error } = await upsertVideographer(supabase, telegramId, defaultName, patch);
        if (error) {
          await notifyDbError(chatId, "menyimpan foto outfit videografer", error);
          return res.status(200).json({ ok: true });
        }

        await setSession(supabase, telegramId, "videographer", "");
        const [{ auth }, { data: spots }] = await Promise.all([
          ensureVideographerAuth(supabase, telegramId),
          supabase.from("videographer_spots").select("id").eq("telegram_id", telegramId)
        ]);

        await sendMessage(
          chatId,
          `✅ <b>Foto outfit videografer berhasil disimpan!</b>${caption ? `\nCiri outfit: <i>"${escapeHtml(caption)}"</i>` : ""}`,
          getVideographerMenu(vg, auth, spots?.length || 0, baseUrl)
        );
        return res.status(200).json({ ok: true });
      }

      const patch = { outfit_photo_id: fileId };
      if (caption) patch.outfit_desc = caption;

      const { profile, activeRunner, error } = await upsertRunnerProfile(supabase, telegramId, defaultName, patch);
      if (error) {
        await notifyDbError(chatId, "menyimpan foto outfit pelari", error);
        return res.status(200).json({ ok: true });
      }

      await setSession(supabase, telegramId, "runner", "");
      await sendMessage(
        chatId,
        `✅ <b>Foto outfit kamu berhasil disimpan!</b>${caption ? `\nCiri outfit: <i>"${escapeHtml(caption)}"</i>` : "\nKamu juga bisa menambahkan keterangan teks lewat tombol Outfit."}`,
        getRunnerMenu(profile, activeRunner, baseUrl, telegramId)
      );
      return res.status(200).json({ ok: true });
    }

    // -------------------------------------------------------------------------
    // B2. DOKUMEN (.GPX / .FIT) — Rute Event & Koreksi Overlay PNG
    // -------------------------------------------------------------------------
    if (!isEdited && msg.document) {
      const doc = msg.document;
      const fileName = String(doc.file_name || "file").trim();
      const lowerName = fileName.toLowerCase();
      const isGpxOrFit =
        lowerName.endsWith(".gpx") ||
        lowerName.endsWith(".fit") ||
        String(doc.mime_type || "").toLowerCase().includes("gpx");

      if (!isGpxOrFit) {
        if (currentState === "awaiting_vg_route" || currentState === "awaiting_overlay_file") {
          await sendMessage(
            chatId,
            "⚠️ Format file tidak didukung. Kirim file berformat <b>.GPX</b> atau <b>.FIT</b> (ekspor dari Strava, Garmin, Coros, dll)."
          );
        }
        return res.status(200).json({ ok: true });
      }

      const caption = String(msg.caption || "").trim().slice(0, 64);

      // Jika Videografer kirim file GPX/FIT langsung tanpa pilih menu dulu -> tanyakan tujuan (Rute vs Koreksi Overlay)
      if (
        currentRole === "videographer" &&
        currentState !== "awaiting_vg_route" &&
        currentState !== "awaiting_overlay_file"
      ) {
        const cleanFileName = fileName.replace(/\|/g, "_").slice(0, 48);
        const cleanCaption = caption.replace(/\|/g, " ");
        await setSession(
          supabase,
          telegramId,
          "videographer",
          `pending_doc|${doc.file_id}|${cleanFileName}|${cleanCaption}`
        );
        await sendMessage(
          chatId,
          `📂 File <b>${escapeHtml(fileName)}</b> diterima!\n\nMau digunakan untuk apa?`,
          {
            inline_keyboard: [
              [{ text: "🗺️ Pasang Jadi Rute Event di Peta", callback_data: "vg_doc_route" }],
              [{ text: "🎨 Koreksi Data Overlay PNG Kamu", callback_data: "vg_doc_overlay" }],
              [{ text: "❌ Batal", callback_data: "menu_videografer" }]
            ]
          }
        );
        return res.status(200).json({ ok: true });
      }

      try {
        const buf = await downloadTelegramFileBuffer(doc.file_id);
        const parsed = await parseActivityFile(buf, fileName);

        if (currentRole === "videographer" && currentState === "awaiting_vg_route") {
          const saved = await saveEventRouteFromParsed(supabase, telegramId, parsed, caption);
          await setSession(supabase, telegramId, "videographer", "");
          const km = ((Number(saved.distance_m) || 0) / 1000).toFixed(2);
          const kmCount = Array.isArray(saved.km_markers) ? saved.km_markers.length : 0;

          await sendMessage(
            chatId,
            [
              "✅ <b>Rute GPX/FIT Berhasil Dipasang di Peta!</b>",
              `• <b>Nama Rute:</b> ${escapeHtml(saved.name)}`,
              `• <b>Total Jarak:</b> ${km} km`,
              `• <b>Penanda KM:</b> ${kmCount} titik KM otomatis terpasang`,
              "",
              "Rute sekarang langsung tampil realtime di peta pelari dan videografer!"
            ].join("\n")
          );
          const { data: vgNow } = await upsertVideographer(supabase, telegramId, defaultName, {});
          if (vgNow) await sendVideographerWelcome(supabase, chatId, vgNow, baseUrl);
          return res.status(200).json({ ok: true });
        }

        // Koreksi Overlay (berlaku untuk Pelari maupun Videografer)
        if (currentRole === "videographer") {
          const { data: vg } = await supabase
            .from("videographers")
            .select("*")
            .eq("telegram_id", telegramId)
            .maybeSingle();
          await setSession(supabase, telegramId, "videographer", "");
          await sendCorrectedOverlayFromActivity(chatId, "videographer", vg, parsed, defaultName);
          if (vg) await sendVideographerWelcome(supabase, chatId, vg, baseUrl);
        } else {
          const profile = await getRunnerProfile(supabase, telegramId);
          await setSession(supabase, telegramId, "runner", "");
          await sendCorrectedOverlayFromActivity(chatId, "runner", profile, parsed, defaultName);
          await sendRunnerWelcome(supabase, chatId, telegramId, baseUrl);
        }
      } catch (err) {
        console.error("GPX/FIT parse error:", err);
        await sendMessage(
          chatId,
          `⚠️ <b>Gagal memproses file ${escapeHtml(fileName)}.</b>\nDetail: <code>${escapeHtml(err?.message || "Format tidak terbaca")}</code>`
        );
      }
      return res.status(200).json({ ok: true });
    }

    // -------------------------------------------------------------------------
    // C. LOKASI (Videografer Stay Pin, Videografer Live, & Pelari Live)
    // -------------------------------------------------------------------------
    if (msg.location) {
      const lat = msg.location.latitude;
      const lng = msg.location.longitude;
      const msgId = msg.message_id;
      const isLive = Boolean(msg.location.live_period);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const activeRoutePolylines = await fetchActiveEventRoutes(supabase);

      if (isEdited) {
        const { data: vgRow } = await supabase
          .from("videographers")
          .select("*")
          .eq("telegram_id", telegramId)
          .maybeSingle();

        // Mode eksklusif: jika videografer sedang memakai GPS Browser (-1), ABAIKAN ping Live Location Telegram!
        if (vgRow?.is_live && Number(vgRow.live_msg_id) === BROWSER_GPS_MSG_ID) {
          return res.status(200).json({ ok: true, ignored_browser_mode: true });
        }

        // Jika videografer punya sesi live tanpa live_msg_id (null), langsung ikat ke pesan Live Location Telegram yang aktif
        if (vgRow?.is_live && vgRow.live_msg_id == null) {
          vgRow.live_msg_id = msgId;
          await supabase
            .from("videographers")
            .update({
              live_msg_id: msgId,
              ...(isLive ? { live_expires_at: computeLiveExpiresIso(msg, nowMs) } : {})
            })
            .eq("telegram_id", telegramId);
        }

        // Jika videografer belum live, simpan ping Live Location aktif di latar belakang agar
        // begitu tombol "📡 Live Tracking" ditekan, langsung tersambung tanpa share Live Loc ulang!
        if (vgRow && !vgRow.is_live) {
          try {
            const prevVgSnap = vgRow.last_run_snapshot || {};
            const lastVgPingMs = prevVgSnap.last_live_at ? new Date(prevVgSnap.last_live_at).getTime() : 0;
            const shouldTouchVg =
              Number(prevVgSnap.session_msg_id || prevVgSnap.live_msg_id) !== Number(msgId) ||
              !Number.isFinite(lastVgPingMs) ||
              nowMs - lastVgPingMs >= 20000;
            if (shouldTouchVg) {
              const updatedVgSnap = {
                ...prevVgSnap,
                session_msg_id: msgId,
                last_lat: lat,
                last_lng: lng,
                last_live_at: nowIso,
                ...(isLive ? { live_expires_at: computeLiveExpiresIso(msg, nowMs) } : {})
              };
              await supabase
                .from("videographers")
                .update({ last_run_snapshot: updatedVgSnap })
                .eq("telegram_id", telegramId);
            }
          } catch {
            // silent fail
          }
        }

        const vgLive =
          vgRow && vgRow.is_live && Number(vgRow.live_msg_id) === Number(msgId) ? vgRow : null;

        if (vgLive) {
          // PENTING (Fix iPhone/iOS): Telegram iOS kadang tidak mengirim ulang field live_period
          // pada edited_message. JANGAN auto-stop saat !isLive agar tracking tidak terpotong tiba-tiba!
          if (vgLive.is_paused) {
            return res.status(200).json({ ok: true });
          }

          const hAcc = Number(msg.location.horizontal_accuracy || 0);
          const vgJustResumed = currentState === "vg_just_resumed";
          if (vgJustResumed) {
            await setSession(supabase, telegramId, "videographer", "");
          }

          let totalDistM = Number(vgLive.total_distance_m || 0);
          let totalPausedSec = Number(vgLive.total_paused_sec || 0);
          let nextLat = vgLive.lat ?? lat;
          let nextLng = vgLive.lng ?? lng;

          if (vgLive.lat != null && vgLive.lng != null) {
            const rawDistM = haversineMeters(vgLive.lat, vgLive.lng, lat, lng);
            const isLowAccuracy =
              Number.isFinite(hAcc) && (hAcc > 140 || (hAcc > 90 && rawDistM < 40));

            if (!isLowAccuracy && rawDistM >= 7) {
              // Baca titik gerak terakhir SEBELUM cek kecepatan agar rejection sebelumnya tidak memicu stuck!
              const { data: recentPts } = await supabase
                .from("vg_track_points")
                .select("lat, lng, recorded_at")
                .eq("telegram_id", telegramId)
                .order("id", { ascending: false })
                .limit(2);

              const lastPt = Array.isArray(recentPts) && recentPts.length >= 1 ? recentPts[0] : null;
              const prev2 = Array.isArray(recentPts) && recentPts.length >= 2 ? recentPts[1] : null;
              const lastMoveMs = lastPt?.recorded_at
                ? new Date(lastPt.recorded_at).getTime()
                : vgLive.live_updated_at
                  ? new Date(vgLive.live_updated_at).getTime()
                  : nowMs - 15000;
              const moveDtSec = Math.max(1, (nowMs - lastMoveMs) / 1000);
              const moveSpeedMps = rawDistM / moveDtSec;

              const isOutlierJump =
                !vgJustResumed &&
                ((rawDistM > 160 && moveSpeedMps > 20) || moveSpeedMps > 45);

              if (!isOutlierJump) {
                const aligned = await alignSegmentToRoad(
                  vgLive.lat,
                  vgLive.lng,
                  lat,
                  lng,
                  vgJustResumed ? null : prev2,
                  { stuckSec: moveDtSec, forceRecover: vgJustResumed, routePolylines: activeRoutePolylines }
                );

                if (!aligned.rejected) {
                  const segDistM = Number.isFinite(aligned.distanceM) ? aligned.distanceM : rawDistM;
                  if (segDistM >= 6) {
                    if (!vgJustResumed && moveDtSec > 25 && segDistM / moveDtSec < 0.55) {
                      const estMoveSec = Math.min(moveDtSec, Math.max(4, segDistM / 2.2));
                      totalPausedSec += Math.max(0, moveDtSec - estMoveSec);
                    }

                    totalDistM += segDistM;
                    nextLat = aligned.finalLat;
                    nextLng = aligned.finalLng;

                    const rowsToInsert = aligned.points.map((pt) => ({
                      telegram_id: telegramId,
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
            }
          }

          const activeElapsedSec = Math.max(
            1,
            calcActiveElapsedSec({ ...vgLive, total_paused_sec: totalPausedSec }, nowMs)
          );
          const avgPaceSec = totalDistM >= 50 ? activeElapsedSec / (totalDistM / 1000) : 0;

          const vgUpdatePayload = {
            lat: nextLat,
            lng: nextLng,
            total_distance_m: totalDistM,
            total_paused_sec: totalPausedSec,
            avg_pace_sec: avgPaceSec,
            is_live: true,
            live_updated_at: nowIso,
            updated_at: nowIso
          };
          if (isLive) {
            vgUpdatePayload.live_expires_at = computeLiveExpiresIso(msg, nowMs);
          }

          await supabase
            .from("videographers")
            .update(vgUpdatePayload)
            .eq("telegram_id", telegramId);

          if (nextLat != null && nextLng != null) {
            await checkAndNotifyRunnersNearLiveVg(
              supabase,
              { ...vgLive, lat: nextLat, lng: nextLng },
              nextLat,
              nextLng,
              baseUrl
            ).catch((e) => console.error("checkAndNotifyRunnersNearLiveVg error:", e?.message || e));
          }
          return res.status(200).json({ ok: true });
        }

        const existingRunner = await getActiveRunner(supabase, telegramId);
        if (!existingRunner || existingRunner.lat == null || existingRunner.lng == null) {
          // Catat ping Live Location aktif di snapshot profil agar saat pelari klik Mulai/Lanjutkan/Ulang
          // bisa langsung lanjut tracking tanpa perlu kirim Live Location ulang!
          try {
            const prof = await getRunnerProfile(supabase, telegramId);
            if (prof) {
              const prevSnap = prof.last_run_snapshot || {};
              const lastPingMs = prevSnap.last_live_at ? new Date(prevSnap.last_live_at).getTime() : 0;
              const shouldTouch =
                Number(prevSnap.session_msg_id) !== Number(msgId) ||
                !Number.isFinite(lastPingMs) ||
                nowMs - lastPingMs >= 20000;
              if (shouldTouch) {
                const updatedSnap = {
                  ...prevSnap,
                  session_msg_id: msgId,
                  last_lat: lat,
                  last_lng: lng,
                  last_live_at: nowIso,
                  ...(isLive ? { live_expires_at: computeLiveExpiresIso(msg, nowMs) } : {})
                };
                await supabase
                  .from("runner_profiles")
                  .update({ last_run_snapshot: updatedSnap })
                  .eq("telegram_id", telegramId);
              }
            }
          } catch {
            // silent fail
          }
          return res.status(200).json({ ok: true });
        }

        // Mode eksklusif: jika pelari sedang memakai GPS Browser (-1), ABAIKAN ping Live Location Telegram!
        if (Number(existingRunner.session_msg_id) === BROWSER_GPS_MSG_ID) {
          return res.status(200).json({ ok: true, ignored_browser_mode: true });
        }

        // Jika sesi baru dipulihkan tanpa session_msg_id (null), langsung ikat ke pesan Live Location Telegram yang aktif
        if (existingRunner.session_msg_id == null) {
          existingRunner.session_msg_id = msgId;
          await supabase
            .from("runners")
            .update({
              session_msg_id: msgId,
              ...(isLive ? { live_expires_at: computeLiveExpiresIso(msg, nowMs) } : {})
            })
            .eq("telegram_id", telegramId);
        }

        // PENTING: Abaikan edited_message dari sesi Live Location lama!
        // Mencegah bug "mental berhenti sendiri" saat pelari memulai ulang Live Location baru.
        if (existingRunner.session_msg_id && Number(existingRunner.session_msg_id) !== Number(msgId)) {
          return res.status(200).json({ ok: true });
        }

        // PENTING (Fix Bug Telegram iPhone/iOS):
        // Di Telegram iPhone, update edited_message saat layar terkunci / pindah aplikasi sering tidak
        // menyertakan field live_period. JANGAN hentikan tracking secara otomatis di sini!
        // Tracking hanya dihentikan jika pelari menekan tombol Stop Tracking / /stop, atau tidak aktif >1 jam.

        // Jika sedang di-PAUSE -> bekukan jarak, garis rute, dan timer!
        if (existingRunner.is_paused) {
          return res.status(200).json({ ok: true });
        }

        const hAcc = Number(msg.location.horizontal_accuracy || 0);
        const runnerJustResumed = currentState === "just_resumed";
        if (runnerJustResumed) {
          await setSession(supabase, telegramId, "runner", "");
        }

        const rawDistM = haversineMeters(existingRunner.lat, existingRunner.lng, lat, lng);
        const isLowAccuracy =
          Number.isFinite(hAcc) && (hAcc > 130 || (hAcc > 85 && rawDistM < 35));

        let totalDistM = Number(existingRunner.total_distance_m || 0);
        let totalPausedSec = Number(existingRunner.total_paused_sec || 0);
        let nextLat = existingRunner.lat;
        let nextLng = existingRunner.lng;

        if (!isLowAccuracy && rawDistM >= 7) {
          // PENTING: Baca waktu titik bergerak TERAKHIR (track_points.recorded_at), BUKAN runners.updated_at!
          // Mencegah bug permanen "tracking stuck" saat 1-2 update sempat tertolak.
          const { data: recentPts } = await supabase
            .from("track_points")
            .select("lat, lng, recorded_at")
            .eq("telegram_id", telegramId)
            .order("id", { ascending: false })
            .limit(2);

          const lastPt = Array.isArray(recentPts) && recentPts.length >= 1 ? recentPts[0] : null;
          const prev2 = Array.isArray(recentPts) && recentPts.length >= 2 ? recentPts[1] : null;
          const lastMoveMs = lastPt?.recorded_at
            ? new Date(lastPt.recorded_at).getTime()
            : existingRunner.updated_at
              ? new Date(existingRunner.updated_at).getTime()
              : nowMs - 15000;
          const moveDtSec = Math.max(1, (nowMs - lastMoveMs) / 1000);
          const moveSpeedMps = rawDistM / moveDtSec;

          // Tolak hanya lompatan GPS ekstrem; izinkan pemulihan setelah tertahan >= 30s atau baru Resume
          const isNormalRecovery = moveDtSec >= 30 && rawDistM <= 3000 && moveSpeedMps <= 9.5;
          const isOutlierJump =
            !runnerJustResumed &&
            !isNormalRecovery &&
            ((rawDistM > 150 && moveSpeedMps > 12) || moveSpeedMps > 35);

          if (!isOutlierJump) {
            const aligned = await alignSegmentToRoad(
              existingRunner.lat,
              existingRunner.lng,
              lat,
              lng,
              runnerJustResumed ? null : prev2,
              { stuckSec: moveDtSec, forceRecover: runnerJustResumed, routePolylines: activeRoutePolylines }
            );

            if (!aligned.rejected) {
              const segDistM = Number.isFinite(aligned.distanceM) ? aligned.distanceM : rawDistM;
              if (segDistM >= 6) {
                // Auto-deteksi jeda berhenti diam (>25 detik tanpa berpindah) agar Time tetap Moving Time
                if (!runnerJustResumed && moveDtSec > 25 && segDistM / moveDtSec < 0.55) {
                  const estMoveSec = Math.min(moveDtSec, Math.max(4, segDistM / 2.2));
                  totalPausedSec += Math.max(0, moveDtSec - estMoveSec);
                }

                totalDistM += segDistM;
                nextLat = aligned.finalLat;
                nextLng = aligned.finalLng;

                const rowsToInsert = aligned.points.map((pt) => ({
                  telegram_id: telegramId,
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
        }

        const activeElapsedSec = Math.max(
          1,
          calcActiveElapsedSec({ ...existingRunner, total_paused_sec: totalPausedSec }, nowMs)
        );
        const avgPaceSec = totalDistM >= 50 ? activeElapsedSec / (totalDistM / 1000) : 0;

        const runnerUpdatePayload = {
          lat: nextLat,
          lng: nextLng,
          total_distance_m: totalDistM,
          total_paused_sec: totalPausedSec,
          avg_pace_sec: avgPaceSec,
          is_active: true,
          updated_at: nowIso
        };
        if (isLive) {
          runnerUpdatePayload.live_expires_at = computeLiveExpiresIso(msg, nowMs);
        }

        await supabase
          .from("runners")
          .update(runnerUpdatePayload)
          .eq("telegram_id", telegramId);

        if (nextLat != null && nextLng != null) {
          const updatedRunnerObj = {
            ...existingRunner,
            lat: nextLat,
            lng: nextLng,
            is_active: true,
            is_paused: false
          };
          await Promise.all([
            checkAndNotifyRunnerNearVideographer(supabase, updatedRunnerObj, nextLat, nextLng, baseUrl),
            checkAndNotifyVideographersRunnerNear(supabase, updatedRunnerObj, nextLat, nextLng, baseUrl)
          ]).catch((e) => console.error("runner edited proximity alerts error:", e?.message || e));
        }

        return res.status(200).json({ ok: true });
      }

      // PESAN LOKASI BARU (!isEdited)
      if (currentRole === "videographer") {
        if (isLive) {
          const { data: prevVg } = await supabase
            .from("videographers")
            .select("*")
            .eq("telegram_id", telegramId)
            .maybeSingle();

          const liveExpiresIso = computeLiveExpiresIso(msg, nowMs);

          // Otomatis lanjutkan sesi bila VG memang sedang live/pause/lanjutkan (meski sempat tekan tombol menu lain)
          const isVgResuming =
            Boolean(prevVg) &&
            Boolean(prevVg.started_at) &&
            (currentState === "awaiting_vg_resume_live" ||
              Boolean(prevVg.is_live) ||
              Boolean(prevVg.is_paused));

          const startSnapped = await snapPointToRoadOrSidewalk(lat, lng, activeRoutePolylines);
          const startLat = startSnapped.lat;
          const startLng = startSnapped.lng;

          let vgPatch;
          if (isVgResuming) {
            let extraPauseSec = 0;
            if (prevVg.is_paused && prevVg.paused_at) {
              extraPauseSec = Math.max(0, (nowMs - new Date(prevVg.paused_at).getTime()) / 1000);
            } else if (prevVg.live_updated_at) {
              const gapSec = (nowMs - new Date(prevVg.live_updated_at).getTime()) / 1000;
              if (gapSec > 30) extraPauseSec = gapSec;
            }
            vgPatch = {
              lat: startLat,
              lng: startLng,
              is_live: true,
              is_paused: false,
              paused_at: null,
              total_paused_sec: Number(prevVg.total_paused_sec || 0) + extraPauseSec,
              live_msg_id: msgId,
              live_expires_at: liveExpiresIso,
              live_updated_at: nowIso,
              profile_completed: true
            };
          } else {
            await supabase.from("vg_track_points").delete().eq("telegram_id", telegramId);
            vgPatch = {
              lat: startLat,
              lng: startLng,
              total_distance_m: 0,
              avg_pace_sec: 0,
              started_at: nowIso,
              is_paused: false,
              paused_at: null,
              total_paused_sec: 0,
              is_live: true,
              live_msg_id: msgId,
              live_expires_at: liveExpiresIso,
              live_updated_at: nowIso,
              profile_completed: true
            };
          }

          const { data: vg, error: vgErr } = await upsertVideographer(supabase, telegramId, defaultName, vgPatch);

          if (vgErr) {
            await notifyDbError(chatId, "memulai live tracking videografer", vgErr);
            return res.status(200).json({ ok: true });
          }

          await supabase.from("vg_track_points").insert({
            telegram_id: telegramId,
            lat: startLat,
            lng: startLng,
            recorded_at: nowIso
          });

          await setSession(supabase, telegramId, "videographer", "");
          const [{ auth }, { data: spots }] = await Promise.all([
            ensureVideographerAuth(supabase, telegramId),
            supabase.from("videographer_spots").select("id").eq("telegram_id", telegramId)
          ]);

          const kmNow = ((Number(vg.total_distance_m) || 0) / 1000).toFixed(2);
          await sendMessage(
            chatId,
            [
              isVgResuming
                ? `<b>▶️ Live Tracking Videografer Dilanjutkan!</b>\nMenyambung dari jarak <b>${kmNow} km</b> · Time <b>${formatSecondsHMS(calcActiveElapsedSec(vg, nowMs))}</b>.`
                : `<b>📡 Live Tracking Videografer Dimulai!</b>\nPosisi, jarak, dan pace <b>${escapeHtml(vg.name)}</b> sekarang tercatat &amp; tampil realtime di peta.`,
              "",
              "Gunakan tombol <b>⏸️ Pause Live</b> atau <b>🛑 Stop Live &amp; Overlay</b> di bawah saat selesai."
            ].join("\n"),
            getVideographerMenu(vg, auth, spots?.length || 0, baseUrl)
          );
          return res.status(200).json({ ok: true });
        }

        await addVideographerSpot(supabase, telegramId, defaultName, chatId, lat, lng, "", baseUrl);
        return res.status(200).json({ ok: true });
      }

      // Mode Pelari: mulai / lanjutkan live tracking
      const [profile, existingRunner] = await Promise.all([
        getRunnerProfile(supabase, telegramId),
        getActiveRunner(supabase, telegramId)
      ]);
      const runnerName = profile?.name || existingRunner?.name || defaultName;
      const todayWib = getWibDateStr();

      // Hitung kapan durasi Live Location Telegram akan habis (aman untuk opsi "Until I turn it off")
      const liveExpiresIso = isLive ? computeLiveExpiresIso(msg, nowMs) : null;

      // Otomatis lanjutkan sesi yang sedang aktif / di-pause / dipulihkan (tidak pernah mereset waktu ke 0
      // meski pelari sempat membuka menu lain atau menyambung ulang Live Location di iPhone!)
      const hasExistingLiveSession =
        Boolean(existingRunner) &&
        existingRunner.lat != null &&
        existingRunner.lng != null &&
        Boolean(existingRunner.started_at);

      const isResuming =
        hasExistingLiveSession &&
        (currentState === "awaiting_resume_live" ||
          Boolean(existingRunner.is_paused) ||
          Number(existingRunner.total_distance_m || 0) > 0 ||
          calcActiveElapsedSec(existingRunner, nowMs) >= 5);

      await setSession(supabase, telegramId, "runner", "");

      // Koreksi titik start/resume ke jalur jalan terdekat
      const startSnapped = await snapPointToRoadOrSidewalk(lat, lng, activeRoutePolylines);
      const startLat = startSnapped.lat;
      const startLng = startSnapped.lng;

      let savedRunner = null;

      if (isResuming) {
        let extraPauseSec = 0;
        if (existingRunner.is_paused && existingRunner.paused_at) {
          extraPauseSec = Math.max(0, (nowMs - new Date(existingRunner.paused_at).getTime()) / 1000);
        } else if (existingRunner.updated_at) {
          const gapSec = (nowMs - new Date(existingRunner.updated_at).getTime()) / 1000;
          if (gapSec > 30) extraPauseSec = gapSec;
        }
        const nextTotalPaused = Number(existingRunner.total_paused_sec || 0) + extraPauseSec;

        const { data: resumedRow, error: resErr } = await supabase
          .from("runners")
          .update({
            name: runnerName,
            bib: profile?.bib || existingRunner.bib || "",
            category: profile?.category || existingRunner.category || "",
            community: profile?.community || existingRunner.community || "",
            gender: profile?.gender || existingRunner.gender || "",
            outfit_desc: profile?.outfit_desc || existingRunner.outfit_desc || "",
            outfit_photo_id: profile?.outfit_photo_id || existingRunner.outfit_photo_id || "",
            lat: startLat,
            lng: startLng,
            is_paused: false,
            paused_at: null,
            total_paused_sec: nextTotalPaused,
            session_msg_id: msgId,
            live_expires_at: liveExpiresIso,
            is_active: true,
            updated_at: nowIso
          })
          .eq("telegram_id", telegramId)
          .select()
          .maybeSingle();

        if (resErr) {
          await notifyDbError(chatId, "melanjutkan pelacakan lokasi pelari", resErr);
          return res.status(200).json({ ok: true });
        }
        savedRunner = resumedRow;
      } else {
        await supabase.from("track_points").delete().eq("telegram_id", telegramId);

        const { data: upsertedRow, error: upsertErr } = await supabase
          .from("runners")
          .upsert(
            {
              telegram_id: telegramId,
              name: runnerName,
              bib: profile?.bib || "",
              category: profile?.category || "",
              community: profile?.community || "",
              gender: profile?.gender || "",
              outfit_desc: profile?.outfit_desc || "",
              outfit_photo_id: profile?.outfit_photo_id || "",
              is_met: Boolean(existingRunner?.is_met),
              met_at: existingRunner?.met_at || null,
              lat: startLat,
              lng: startLng,
              total_distance_m: 0,
              avg_pace_sec: 0,
              started_at: nowIso,
              is_paused: false,
              paused_at: null,
              total_paused_sec: 0,
              session_msg_id: msgId,
              live_expires_at: liveExpiresIso,
              is_active: true,
              updated_at: nowIso
            },
            { onConflict: "telegram_id" }
          )
          .select()
          .maybeSingle();

        if (upsertErr) {
          await notifyDbError(chatId, "memulai pelacakan lokasi pelari", upsertErr);
          return res.status(200).json({ ok: true });
        }
        savedRunner = upsertedRow;
      }

      await supabase.from("track_points").insert({
        telegram_id: telegramId,
        lat: startLat,
        lng: startLng,
        recorded_at: nowIso
      });

      await supabase.from("daily_logs").upsert(
        {
          run_date: todayWib,
          telegram_id: telegramId,
          chat_id: chatId,
          name: runnerName,
          bib: profile?.bib || "",
          community: profile?.community || "",
          has_tracked: true,
          updated_at: nowIso
        },
        { onConflict: "run_date,telegram_id" }
      );

      const bibText = profile?.bib ? ` (#${escapeHtml(profile.bib)})` : "";
      const commText = profile?.community ? ` · 🤝 ${escapeHtml(profile.community)}` : "";

      if (isLive) {
        const kmNow = ((Number(savedRunner?.total_distance_m) || 0) / 1000).toFixed(2);
        const timeNowStr = formatSecondsHMS(calcActiveElapsedSec(savedRunner, nowMs));
        const startHeading = isResuming
          ? `<b>▶️ Pelacakan dilanjutkan untuk ${escapeHtml(runnerName)}${bibText}${commText}!</b>\nMenyambung dari jarak <b>${kmNow} km</b> · Time <b>${timeNowStr}</b>.`
          : `<b>🟢 Pelacakan dimulai untuk ${escapeHtml(runnerName)}${bibText}${commText}!</b>\nPosisi, jarak, dan <b>Average Pace</b> kamu otomatis tampil di peta tracking.`;

        await sendMessage(
          chatId,
          [
            startHeading,
            "",
            "🔒 <i>Privasi aman — lokasi kamu hanya bisa dilihat oleh videografer &amp; teman di komunitas yang sama.</i>",
            "",
            "Gunakan tombol di bawah untuk cek posisi videografer, <b>Pause</b> sementara, atau <b>Stop &amp; Selesai</b>:"
          ].join("\n"),
          getRunnerMenu(profile || { name: runnerName, profile_completed: true }, savedRunner || true, baseUrl, telegramId)
        );

        const startedRunnerObj = savedRunner || {
          telegram_id: telegramId,
          name: runnerName,
          bib: profile?.bib || "",
          category: profile?.category || "",
          community: profile?.community || "",
          gender: profile?.gender || "",
          outfit_desc: profile?.outfit_desc || "",
          is_active: true,
          is_paused: false,
          is_met: false
        };
        await Promise.all([
          notifyVideographersRunnerStartedLive(supabase, startedRunnerObj, baseUrl),
          checkAndNotifyRunnerNearVideographer(supabase, startedRunnerObj, startLat, startLng, baseUrl),
          checkAndNotifyVideographersRunnerNear(supabase, startedRunnerObj, startLat, startLng, baseUrl)
        ]).catch((e) => console.error("runner start alerts error:", e?.message || e));
      } else {
        await sendMessage(
          chatId,
          `Titik lokasi diterima untuk <b>${escapeHtml(runnerName)}${bibText}</b>, tetapi ini adalah lokasi diam (bukan Live Location).\n\nAgar bergerak otomatis saat berlari, pilih <b>Share My Live Location</b>.`,
          getRunnerMenu(profile || { name: runnerName, profile_completed: true }, savedRunner || true, baseUrl, telegramId)
        );
      }

      return res.status(200).json({ ok: true });
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("Webhook error:", err);
    return res.status(200).json({ ok: false });
  }
}
