import { createRequire } from "module";

const require = createRequire(import.meta.url);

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

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function simplifyTrackPoints(rawPoints, maxPoints = 450) {
  if (!Array.isArray(rawPoints) || rawPoints.length <= maxPoints) {
    return rawPoints.map((p) => [Number(p.lat.toFixed(6)), Number(p.lng.toFixed(6))]);
  }
  const step = (rawPoints.length - 1) / (maxPoints - 1);
  const out = [];
  for (let i = 0; i < maxPoints - 1; i += 1) {
    const p = rawPoints[Math.round(i * step)];
    out.push([Number(p.lat.toFixed(6)), Number(p.lng.toFixed(6))]);
  }
  const last = rawPoints[rawPoints.length - 1];
  out.push([Number(last.lat.toFixed(6)), Number(last.lng.toFixed(6))]);
  return out;
}

function computeKmMarkers(rawPoints) {
  const markers = [];
  if (!Array.isArray(rawPoints) || rawPoints.length < 2) return markers;

  let accumM = 0;
  let nextKm = 1;

  for (let i = 1; i < rawPoints.length; i += 1) {
    const prev = rawPoints[i - 1];
    const curr = rawPoints[i];
    const segM = haversineMeters(prev.lat, prev.lng, curr.lat, curr.lng);
    if (!Number.isFinite(segM) || segM <= 0 || segM > 5000) continue;

    while (accumM + segM >= nextKm * 1000 && nextKm <= 100) {
      const remain = nextKm * 1000 - accumM;
      const ratio = Math.max(0, Math.min(1, remain / segM));
      const mLat = prev.lat + (curr.lat - prev.lat) * ratio;
      const mLng = prev.lng + (curr.lng - prev.lng) * ratio;
      markers.push({
        km: nextKm,
        lat: Number(mLat.toFixed(6)),
        lng: Number(mLng.toFixed(6))
      });
      nextKm += 1;
    }
    accumM += segM;
  }

  return markers;
}

function computeStatsFromPoints(rawPoints) {
  let totalDistanceM = 0;
  let movingTimeSec = 0;
  let firstTimeMs = null;
  let lastTimeMs = null;

  for (let i = 0; i < rawPoints.length; i += 1) {
    const curr = rawPoints[i];
    if (curr.timeMs != null && Number.isFinite(curr.timeMs)) {
      if (firstTimeMs === null) firstTimeMs = curr.timeMs;
      lastTimeMs = curr.timeMs;
    }

    if (i === 0) continue;
    const prev = rawPoints[i - 1];
    const dM = haversineMeters(prev.lat, prev.lng, curr.lat, curr.lng);
    if (!Number.isFinite(dM) || dM > 5000) continue;

    if (dM >= 0.5) {
      totalDistanceM += dM;
    }

    if (prev.timeMs != null && curr.timeMs != null && curr.timeMs > prev.timeMs) {
      const dt = (curr.timeMs - prev.timeMs) / 1000;
      const speed = dM / dt;
      // Hitung sebagai moving time jika jeda <= 20 detik dan bergerak wajar (atau kecepatan >= 0.45 m/s)
      if (dt <= 20 && (speed >= 0.45 || dM >= 1.5)) {
        movingTimeSec += dt;
      } else if (dt <= 60 && speed >= 0.6) {
        movingTimeSec += dt;
      }
    }
  }

  const elapsedTimeSec =
    firstTimeMs !== null && lastTimeMs !== null && lastTimeMs > firstTimeMs
      ? (lastTimeMs - firstTimeMs) / 1000
      : 0;

  const finalTimeSec = movingTimeSec > 0 ? movingTimeSec : elapsedTimeSec;
  const distKm = totalDistanceM / 1000;
  const avgPaceSec = distKm >= 0.05 && finalTimeSec > 0 ? finalTimeSec / distKm : 0;

  return {
    totalDistanceM,
    movingTimeSec: Math.round(movingTimeSec),
    elapsedTimeSec: Math.round(elapsedTimeSec),
    timeSec: Math.round(finalTimeSec),
    avgPaceSec
  };
}

export function parseGpxBuffer(buffer, fallbackName = "Rute GPX") {
  const xml = Buffer.isBuffer(buffer) ? buffer.toString("utf-8") : String(buffer || "");
  if (!xml || xml.length < 20) {
    throw new Error("File GPX kosong atau tidak valid.");
  }

  // Ambil nama rute/track dari tag <name>
  const trkNameMatch =
    xml.match(/<(?:trk|rte)[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>/i) ||
    xml.match(/<name>([\s\S]*?)<\/name>/i);
  const cleanFallback = String(fallbackName || "Rute GPX").replace(/\.(gpx|fit)$/i, "").trim();
  const routeName = (decodeXmlEntities(trkNameMatch?.[1]) || cleanFallback || "Rute GPX").slice(0, 64);

  const rawPoints = [];

  // 1. Cari <trkpt> (trackpoints), lalu fallback <rtept> (route points)
  const extractTagPoints = (tagName) => {
    const regex = new RegExp(
      `<${tagName}\\b([^>]*?)(?:>([\\s\\S]*?)<\\/${tagName}>|\\/>)`,
      "gi"
    );
    let m;
    while ((m = regex.exec(xml)) !== null) {
      const attrs = m[1] || "";
      const inner = m[2] || "";
      const latM = attrs.match(/\blat=["']([^"']+)["']/i);
      const lonM = attrs.match(/\blon=["']([^"']+)["']/i);
      if (!latM || !lonM) continue;

      const lat = Number(latM[1]);
      const lng = Number(lonM[1]);
      if (!isValidLatLng(lat, lng)) continue;

      let timeMs = null;
      if (inner) {
        const tMatch = inner.match(/<time>([^<]+)<\/time>/i);
        if (tMatch && tMatch[1]) {
          const parsedT = Date.parse(tMatch[1].trim());
          if (Number.isFinite(parsedT)) timeMs = parsedT;
        }
      }
      rawPoints.push({ lat, lng, timeMs });
    }
  };

  extractTagPoints("trkpt");
  if (rawPoints.length < 2) {
    rawPoints.length = 0;
    extractTagPoints("rtept");
  }

  if (rawPoints.length < 2) {
    throw new Error("File GPX tidak memiliki titik koordinat (<trkpt> atau <rtept>) yang cukup.");
  }

  const stats = computeStatsFromPoints(rawPoints);
  const points = simplifyTrackPoints(rawPoints, 450);
  const kmMarkers = computeKmMarkers(rawPoints);

  return {
    format: "gpx",
    name: routeName,
    totalDistanceM: stats.totalDistanceM,
    timeSec: stats.timeSec,
    movingTimeSec: stats.movingTimeSec,
    elapsedTimeSec: stats.elapsedTimeSec,
    avgPaceSec: stats.avgPaceSec,
    points,
    kmMarkers,
    pointCount: rawPoints.length
  };
}

export async function parseFitBuffer(buffer, fallbackName = "Rute FIT") {
  const FitParserMod = require("fit-file-parser");
  const FitParser = FitParserMod?.default || FitParserMod;

  if (typeof FitParser !== "function") {
    throw new Error("Parser FIT tidak tersedia di server.");
  }

  const parser = new FitParser({
    force: true,
    speedUnit: "m/s",
    lengthUnit: "m",
    temperatureUnit: "celsius",
    elapsedRecordField: true,
    mode: "list"
  });

  const data = await new Promise((resolve, reject) => {
    parser.parse(buffer, (err, parsed) => {
      if (err) reject(err);
      else resolve(parsed);
    });
  });

  if (!data || typeof data !== "object") {
    throw new Error("File FIT gagal dibaca atau rusak.");
  }

  const rawPoints = [];
  const records = Array.isArray(data.records) ? data.records : [];

  for (const rec of records) {
    const lat = Number(rec?.position_lat);
    const lng = Number(rec?.position_long);
    if (!isValidLatLng(lat, lng)) continue;

    let timeMs = null;
    if (rec?.timestamp) {
      const t = rec.timestamp instanceof Date ? rec.timestamp.getTime() : Date.parse(rec.timestamp);
      if (Number.isFinite(t)) timeMs = t;
    }
    rawPoints.push({ lat, lng, timeMs });
  }

  const session = Array.isArray(data.sessions) && data.sessions.length > 0 ? data.sessions[0] : null;
  const course = Array.isArray(data.courses) && data.courses.length > 0 ? data.courses[0] : null;

  const ptStats = rawPoints.length >= 2 ? computeStatsFromPoints(rawPoints) : {
    totalDistanceM: 0,
    movingTimeSec: 0,
    elapsedTimeSec: 0,
    timeSec: 0,
    avgPaceSec: 0
  };

  // Prioritaskan data resmi jam GPS (Garmin/Coros/Suunto) dari session FIT jika tersedia
  const sessionDistM = Number(session?.total_distance || 0);
  const totalDistanceM =
    Number.isFinite(sessionDistM) && sessionDistM > 0 ? sessionDistM : ptStats.totalDistanceM;

  const sessionTimerSec = Number(session?.total_timer_time || 0);
  const sessionElapsedSec = Number(session?.total_elapsed_time || 0);
  const timeSec =
    Number.isFinite(sessionTimerSec) && sessionTimerSec > 0
      ? Math.round(sessionTimerSec)
      : Number.isFinite(sessionElapsedSec) && sessionElapsedSec > 0
        ? Math.round(sessionElapsedSec)
        : ptStats.timeSec;

  const distKm = totalDistanceM / 1000;
  let avgPaceSec = 0;
  if (distKm >= 0.05 && timeSec > 0) {
    avgPaceSec = timeSec / distKm;
  } else {
    const avgSpeedMps = Number(session?.enhanced_avg_speed || session?.avg_speed || 0);
    if (Number.isFinite(avgSpeedMps) && avgSpeedMps > 0.2) {
      avgPaceSec = 1000 / avgSpeedMps;
    }
  }

  const cleanFallback = String(fallbackName || "Rute FIT").replace(/\.(gpx|fit)$/i, "").trim();
  const routeName = String(course?.name || cleanFallback || "Rute FIT").trim().slice(0, 64);

  const points = simplifyTrackPoints(rawPoints, 450);
  const kmMarkers = computeKmMarkers(rawPoints);

  if (totalDistanceM <= 0 && points.length < 2) {
    throw new Error("File FIT tidak memiliki data jarak atau koordinat GPS.");
  }

  return {
    format: "fit",
    name: routeName,
    totalDistanceM,
    timeSec,
    movingTimeSec: timeSec,
    elapsedTimeSec: Math.round(sessionElapsedSec || ptStats.elapsedTimeSec || timeSec),
    avgPaceSec,
    points,
    kmMarkers,
    pointCount: rawPoints.length
  };
}

export async function parseActivityFile(buffer, filename = "") {
  const lower = String(filename || "").toLowerCase().trim();

  if (lower.endsWith(".fit")) {
    return parseFitBuffer(buffer, filename);
  }
  if (lower.endsWith(".gpx") || lower.endsWith(".xml")) {
    return parseGpxBuffer(buffer, filename);
  }

  // Auto-detect dari header file: FIT memiliki signature ".FIT" di byte 8..11
  if (Buffer.isBuffer(buffer) && buffer.length >= 12) {
    const sig = buffer.subarray(8, 12).toString("ascii");
    if (sig === ".FIT") {
      return parseFitBuffer(buffer, filename);
    }
  }

  const head = Buffer.isBuffer(buffer) ? buffer.subarray(0, 200).toString("utf-8") : String(buffer).slice(0, 200);
  if (head.includes("<gpx") || head.includes("<?xml")) {
    return parseGpxBuffer(buffer, filename);
  }

  throw new Error("Format file harus .GPX atau .FIT (dari Strava, Garmin, Coros, dll).");
}
