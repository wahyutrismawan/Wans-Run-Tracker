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

function parseGpxTimestampMs(rawStr) {
  if (!rawStr) return null;
  let s = String(rawStr).trim();
  if (!s) return null;

  // Normalisasi format tanggal dari berbagai aplikasi sportwatch
  // Contoh: "2026/11/28 06:00:01" atau "2026-11-28 06:00:01+0700"
  s = s.replace(/^(\d{4})\/(\d{2})\/(\d{2})/, "$1-$2-$3");
  s = s.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, "$1T$2");
  s = s.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");

  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function normalizeDurationSec(rawVal, elapsedHintSec = 0) {
  const v = Number(rawVal);
  if (!Number.isFinite(v) || v <= 0) return 0;

  // Jika tertulis dalam milidetik (misal 1850000 ms)
  if (elapsedHintSec > 0 && v > elapsedHintSec * 50 && v / 1000 <= elapsedHintSec * 1.15) {
    return Math.round(v / 1000);
  }
  if (elapsedHintSec > 0 && v > elapsedHintSec * 1.18) {
    return 0;
  }
  if (elapsedHintSec > 60 && v < 5) {
    return 0;
  }
  return Math.round(v);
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

function computeKmMarkers(segments) {
  const markers = [];
  if (!Array.isArray(segments) || segments.length === 0) return markers;

  let accumM = 0;
  let nextKm = 1;

  for (const seg of segments) {
    if (!Array.isArray(seg) || seg.length < 2) continue;
    for (let i = 1; i < seg.length; i += 1) {
      const prev = seg[i - 1];
      const curr = seg[i];
      const segM = haversineMeters(prev.lat, prev.lng, curr.lat, curr.lng);
      if (!Number.isFinite(segM) || segM <= 0 || segM > 50000) continue;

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
  }

  return markers;
}

/**
 * Mesin hitung akurat untuk GPX Sportwatch (Garmin, Coros, Zepp/Amazfit, Huawei, Mi Fitness, Strava, Polar, Suunto):
 * 1. Mengukur interval sampling asli jam (medianDt: 1 dtk, 2 dtk, 5 dtk, 10 dtk, dll) secara adaptif.
 * 2. Memisahkan secara tegas:
 *    - activityTimeSec (Timer/Workout Time jam): seluruh waktu rekaman aktif dikurangi jeda pause jam & jeda <trkseg>.
 *    - movingTimeSec (Strava-style Moving Time): dikurangi jeda pause jam DAN jeda berhenti diam tanpa pause
 *      (memanfaatkan <cad> cadence / <speed> jika ada di GPX + jendela bersih ±5 detik).
 *    - elapsedTimeSec: waktu total dari titik awal sampai akhir.
 */
function computeAccurateStatsFromSegments(segments) {
  const positiveDts = [];
  let globalFirstTimeMs = null;
  let globalLastTimeMs = null;

  for (const seg of segments) {
    if (!Array.isArray(seg) || seg.length === 0) continue;
    for (let i = 0; i < seg.length; i += 1) {
      const t = seg[i].timeMs;
      if (t != null && Number.isFinite(t)) {
        if (globalFirstTimeMs === null || t < globalFirstTimeMs) globalFirstTimeMs = t;
        if (globalLastTimeMs === null || t > globalLastTimeMs) globalLastTimeMs = t;
      }
      if (i > 0) {
        const t0 = seg[i - 1].timeMs;
        if (t0 != null && t != null && t > t0) {
          const dt = (t - t0) / 1000;
          if (dt >= 0.1 && dt <= 60) positiveDts.push(dt);
        }
      }
    }
  }

  positiveDts.sort((a, b) => a - b);
  const medianDt = positiveDts.length > 0 ? positiveDts[Math.floor(positiveDts.length / 2)] : 1;

  // Ambang jeda pause adaptif mengikuti sampling rate asli sportwatch
  const pauseGapSec = Math.max(5, Math.min(40, medianDt * 4 + 1));
  const winHalfMs = Math.max(4500, medianDt * 3000);

  let totalDistanceM = 0;
  let activityTimeSec = 0;
  let movingTimeSec = 0;
  let pauseGapCount = Math.max(0, segments.filter((s) => Array.isArray(s) && s.length >= 2).length - 1);

  for (const seg of segments) {
    if (!Array.isArray(seg) || seg.length < 2) continue;
    const n = seg.length;

    const isGap = new Array(n).fill(false);
    const stepD = new Array(n).fill(0);
    const stepDt = new Array(n).fill(0);

    for (let i = 1; i < n; i += 1) {
      const d = haversineMeters(seg[i - 1].lat, seg[i - 1].lng, seg[i].lat, seg[i].lng);
      stepD[i] = Number.isFinite(d) && d > 0 && d <= 50000 ? d : 0;

      const t0 = seg[i - 1].timeMs;
      const t1 = seg[i].timeMs;
      const dt = t0 != null && t1 != null && t1 > t0 ? (t1 - t0) / 1000 : 0;
      stepDt[i] = dt;

      if (dt > pauseGapSec) {
        const instSpeed = dt > 0 ? stepD[i] / dt : 0;
        // Bedakan smart-recording / dropout GPS singkat saat berlari vs jeda pause jam:
        // - Jeda pendek (<= 12 dtk) dengan kecepatan >= 0.9 m/s -> tetap dihitung (Smart Recording)
        // - Jeda sedang (12-45 dtk) hanya dihitung jika benar-benar lari kontinu di terowongan (1.7 - 8.5 m/s)
        // - Jeda > 45 dtk -> selalu jeda pause jam
        const isContinuousSmartRec = dt <= 12 && instSpeed >= 0.9 && instSpeed <= 8.5;
        const isTunnelDropout = dt > 12 && dt <= 45 && instSpeed >= 1.7 && instSpeed <= 8.5;

        if (!isContinuousSmartRec && !isTunnelDropout) {
          isGap[i] = true;
          pauseGapCount += 1;
        }
      }
    }

    // Pecah segmen di setiap titik jeda pause jam
    let subStart = 0;
    for (let endIdx = 1; endIdx <= n; endIdx += 1) {
      if (endIdx < n && !isGap[endIdx]) continue;

      const subLen = endIdx - subStart;
      if (subLen >= 2) {
        for (let k = 1; k < subLen; k += 1) {
          const origIdx = subStart + k;
          totalDistanceM += stepD[origIdx];
          activityTimeSec += stepDt[origIdx];
        }

        // Hitung Moving Time di dalam sub-segmen aktif
        let leftI = 0;
        let rightI = 0;
        for (let k = 1; k < subLen; k += 1) {
          const origIdx = subStart + k;
          const dtK = stepDt[origIdx];
          if (dtK <= 0) continue;

          const pPrev = seg[origIdx - 1];
          const pCurr = seg[origIdx];

          // 1. Jika GPX membawa cadence (spm) atau speed dari sensor jam, prioritaskan!
          if ((pPrev.cad != null && pPrev.cad >= 25) || (pCurr.cad != null && pCurr.cad >= 25)) {
            movingTimeSec += dtK;
            continue;
          }
          if (pCurr.speed != null && pCurr.speed >= 0.7) {
            movingTimeSec += dtK;
            continue;
          }
          if (pCurr.speed != null && pCurr.speed < 0.35 && (pCurr.cad == null || pCurr.cad < 15)) {
            continue;
          }

          // 2. Evaluasi jendela bergulir berbasis perpindahan bersih
          const t0 = pPrev.timeMs;
          const t1 = pCurr.timeMs;
          if (t0 == null || t1 == null || t1 <= t0) continue;

          const midT = (t0 + t1) / 2;
          while (
            leftI < k - 1 &&
            seg[subStart + leftI].timeMs != null &&
            midT - seg[subStart + leftI].timeMs > winHalfMs
          ) {
            leftI += 1;
          }
          if (rightI < k) rightI = k;
          while (
            rightI < subLen - 1 &&
            seg[subStart + rightI].timeMs != null &&
            seg[subStart + rightI].timeMs - midT < winHalfMs
          ) {
            rightI += 1;
          }

          const ws = subStart + Math.min(leftI, k - 1);
          const we = subStart + Math.max(rightI, k);
          const wsT = seg[ws].timeMs;
          const weT = seg[we].timeMs;
          if (wsT == null || weT == null || weT <= wsT) continue;

          const wDt = (weT - wsT) / 1000;
          const wNetD = haversineMeters(seg[ws].lat, seg[ws].lng, seg[we].lat, seg[we].lng);
          const wNetSpd = wNetD / wDt;

          // Proteksi tikungan balik tajam 180° (U-turn)
          const hlDt = (t0 - wsT) / 1000;
          const hrDt = (weT - t1) / 1000;
          const lSpd =
            hlDt >= 2 ? haversineMeters(seg[ws].lat, seg[ws].lng, pPrev.lat, pPrev.lng) / hlDt : 0;
          const rSpd =
            hrDt >= 2 ? haversineMeters(pCurr.lat, pCurr.lng, seg[we].lat, seg[we].lng) / hrDt : 0;

          if (wNetSpd >= 0.65 || (lSpd >= 1.0 && rSpd >= 1.0)) {
            movingTimeSec += dtK;
          }
        }
      }

      subStart = endIdx;
    }
  }

  const elapsedTimeSec =
    globalFirstTimeMs !== null && globalLastTimeMs !== null && globalLastTimeMs > globalFirstTimeMs
      ? Math.round((globalLastTimeMs - globalFirstTimeMs) / 1000)
      : 0;

  const actSec = Math.round(activityTimeSec);
  const movSec = Math.round(movingTimeSec);

  return {
    totalDistanceM,
    activityTimeSec: actSec > 0 ? actSec : elapsedTimeSec,
    movingTimeSec: movSec > 0 ? movSec : actSec > 0 ? actSec : elapsedTimeSec,
    elapsedTimeSec: elapsedTimeSec > 0 ? elapsedTimeSec : actSec,
    pauseGapCount,
    medianDt
  };
}

function extractPointsFromXmlBlock(blockXml, tagName) {
  const pts = [];
  let maxEmbeddedDistM = 0;
  const regex = new RegExp(
    `<${tagName}\\b([^>]*?)(?:>([\\s\\S]*?)<\\/${tagName}>|\\/>)`,
    "gi"
  );
  let m;
  while ((m = regex.exec(blockXml)) !== null) {
    const attrs = m[1] || "";
    const inner = m[2] || "";
    const latM = attrs.match(/\blat=["']([^"']+)["']/i);
    const lonM = attrs.match(/\blon=["']([^"']+)["']/i);
    if (!latM || !lonM) continue;

    const lat = Number(latM[1]);
    const lng = Number(lonM[1]);
    if (!isValidLatLng(lat, lng)) continue;

    let timeMs = null;
    let cad = null;
    let speed = null;

    if (inner) {
      const tMatch = inner.match(/<(?:[a-z0-9_-]+:)?time\b[^>]*>([^<]+)<\/(?:[a-z0-9_-]+:)?time>/i);
      if (tMatch && tMatch[1]) {
        timeMs = parseGpxTimestampMs(tMatch[1]);
      }

      const dMatch = inner.match(/<(?:[a-z0-9_-]+:)?distance>([0-9.]+)<\/(?:[a-z0-9_-]+:)?distance>/i);
      if (dMatch && dMatch[1]) {
        const dVal = Number(dMatch[1]);
        if (Number.isFinite(dVal) && dVal > maxEmbeddedDistM) {
          maxEmbeddedDistM = dVal;
        }
      }

      const cMatch = inner.match(/<(?:[a-z0-9_-]+:)?(?:cad|cadence)>([0-9.]+)<\/(?:[a-z0-9_-]+:)?(?:cad|cadence)>/i);
      if (cMatch && cMatch[1]) {
        const cVal = Number(cMatch[1]);
        if (Number.isFinite(cVal)) cad = cVal;
      }

      const sMatch = inner.match(/<(?:[a-z0-9_-]+:)?speed>([0-9.]+)<\/(?:[a-z0-9_-]+:)?speed>/i);
      if (sMatch && sMatch[1]) {
        const sVal = Number(sMatch[1]);
        if (Number.isFinite(sVal) && sVal >= 0 && sVal <= 30) speed = sVal;
      }
    }
    pts.push({ lat, lng, timeMs, cad, speed });
  }
  return { pts, maxEmbeddedDistM };
}

function extractGpxSummaryMetadata(xml, elapsedHintSec) {
  // 1. Pisahkan isi <trkseg> agar tidak bentrok dengan tag titik GPS
  const withoutSegs = xml.replace(/<trkseg\b[^>]*>[\s\S]*?<\/trkseg>/gi, " ");

  // 2. Jika ada blok <lap> (mis. gpxdata:lap), JUMLAHKAN SEMUA lap (jangan hanya ambil lap pertama!)
  let lapDistSumM = 0;
  let lapTimerSumSec = 0;
  let lapMovingSumSec = 0;
  let lapCount = 0;

  const lapRegex = /<(?:[a-z0-9_-]+:)?lap\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?lap>/gi;
  let lapM;
  while ((lapM = lapRegex.exec(withoutSegs)) !== null) {
    lapCount += 1;
    const lapBody = lapM[1] || "";

    const ld = lapBody.match(/<(?:[a-z0-9_-]+:)?(?:total_?distance|distance)>([0-9.]+)<\//i);
    if (ld && Number.isFinite(Number(ld[1]))) lapDistSumM += Number(ld[1]);

    const lt = lapBody.match(
      /<(?:[a-z0-9_-]+:)?(?:timer_?time|total_?timer_?time|activity_?time|duration|elapsed_?time)>([0-9.]+)<\//i
    );
    if (lt && Number.isFinite(Number(lt[1]))) lapTimerSumSec += Number(lt[1]);

    const lm = lapBody.match(/<(?:[a-z0-9_-]+:)?(?:moving_?time|total_?moving_?time)>([0-9.]+)<\//i);
    if (lm && Number.isFinite(Number(lm[1]))) lapMovingSumSec += Number(lm[1]);
  }

  // 3. Cari ringkasan level teratas (di luar <trkseg> & di luar <lap>)
  const topOnly = withoutSegs.replace(/<(?:[a-z0-9_-]+:)?lap\b[^>]*>[\s\S]*?<\/(?:[a-z0-9_-]+:)?lap>/gi, " ");

  let topDistM = 0;
  let topActivitySec = 0;
  let topMovingSec = 0;

  const td = topOnly.match(/<(?:[a-z0-9_-]+:)?(?:total_?distance|distance)>([0-9.]+)<\//i);
  if (td && Number.isFinite(Number(td[1])) && Number(td[1]) > 0) {
    topDistM = Number(td[1]);
  }

  const ta = topOnly.match(
    /<(?:[a-z0-9_-]+:)?(?:total_?timer_?time|timer_?time|activity_?time|workout_?time|duration|total_?time)>([0-9.]+)<\//i
  );
  if (ta) {
    topActivitySec = normalizeDurationSec(ta[1], elapsedHintSec);
  }

  const tm = topOnly.match(/<(?:[a-z0-9_-]+:)?(?:total_?moving_?time|moving_?time)>([0-9.]+)<\//i);
  if (tm) {
    topMovingSec = normalizeDurationSec(tm[1], elapsedHintSec);
  }

  const normLapTimer = lapCount > 0 ? normalizeDurationSec(lapTimerSumSec, elapsedHintSec) : 0;
  const normLapMoving = lapCount > 0 ? normalizeDurationSec(lapMovingSumSec, elapsedHintSec) : 0;

  return {
    summaryDistM: topDistM > 0 ? topDistM : lapDistSumM,
    summaryActivitySec: topActivitySec > 0 ? topActivitySec : normLapTimer,
    summaryMovingSec: topMovingSec > 0 ? topMovingSec : normLapMoving
  };
}

export function parseGpxBuffer(buffer, fallbackName = "Rute GPX") {
  const xml = Buffer.isBuffer(buffer) ? buffer.toString("utf-8") : String(buffer || "");
  if (!xml || xml.length < 20) {
    throw new Error("File GPX kosong atau tidak valid.");
  }

  const trkNameMatch =
    xml.match(/<(?:trk|rte)[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>/i) ||
    xml.match(/<name>([\s\S]*?)<\/name>/i);
  const cleanFallback = String(fallbackName || "Rute GPX").replace(/\.(gpx|fit)$/i, "").trim();
  const routeName = (decodeXmlEntities(trkNameMatch?.[1]) || cleanFallback || "Rute GPX").slice(0, 64);

  const segments = [];
  let maxPointDistM = 0;
  const segRegex = /<trkseg\b[^>]*>([\s\S]*?)<\/trkseg>/gi;
  let segMatch;
  while ((segMatch = segRegex.exec(xml)) !== null) {
    const { pts, maxEmbeddedDistM } = extractPointsFromXmlBlock(segMatch[1], "trkpt");
    if (maxEmbeddedDistM > maxPointDistM) maxPointDistM = maxEmbeddedDistM;
    if (pts.length > 0) segments.push(pts);
  }

  if (segments.length === 0) {
    const trkRes = extractPointsFromXmlBlock(xml, "trkpt");
    if (trkRes.maxEmbeddedDistM > maxPointDistM) maxPointDistM = trkRes.maxEmbeddedDistM;
    if (trkRes.pts.length >= 2) {
      segments.push(trkRes.pts);
    } else {
      const rteRes = extractPointsFromXmlBlock(xml, "rtept");
      if (rteRes.pts.length >= 2) segments.push(rteRes.pts);
    }
  }

  const allRawPoints = segments.flat();
  if (allRawPoints.length < 2) {
    throw new Error("File GPX tidak memiliki titik koordinat (<trkpt> atau <rtept>) yang cukup.");
  }

  const stats = computeAccurateStatsFromSegments(segments);
  const meta = extractGpxSummaryMetadata(xml, stats.elapsedTimeSec);

  // Gunakan jarak embedded GPX hanya jika jelas bersatuan meter (mendekati jarak haversine)
  let totalDistanceM = stats.totalDistanceM;
  const candidateDist = maxPointDistM > 0 ? maxPointDistM : meta.summaryDistM;
  if (candidateDist > 0 && stats.totalDistanceM > 0) {
    const ratio = candidateDist / stats.totalDistanceM;
    if (ratio >= 0.75 && ratio <= 1.25) {
      totalDistanceM = candidateDist;
    }
  } else if (candidateDist > 0 && stats.totalDistanceM === 0) {
    totalDistanceM = candidateDist;
  }

  const activityTimeSec =
    meta.summaryActivitySec > 0 ? meta.summaryActivitySec : stats.activityTimeSec;
  const movingTimeSec =
    meta.summaryMovingSec > 0 ? meta.summaryMovingSec : stats.movingTimeSec;
  const elapsedTimeSec = stats.elapsedTimeSec || activityTimeSec;

  // Pilih durasi default yang paling sesuai dengan tampilan sportwatch:
  // - Jika file GPX memiliki ekstensi summary atau jeda pause jam/segmen eksplisit -> Activity Time (Timer Jam)
  // - Jika file GPX terekam kontinu tanpa pause jam namun ada jeda diam (lampu merah/minum) -> Moving Time
  let defaultMode = "activity";
  let timeSec = activityTimeSec;
  if (meta.summaryMovingSec > 0) {
    defaultMode = "moving";
    timeSec = movingTimeSec;
  } else if (meta.summaryActivitySec > 0 || stats.pauseGapCount > 0) {
    defaultMode = "activity";
    timeSec = activityTimeSec;
  } else if (movingTimeSec > 0 && activityTimeSec - movingTimeSec >= 10) {
    defaultMode = "moving";
    timeSec = movingTimeSec;
  }

  const distKm = totalDistanceM / 1000;
  const avgPaceSec = distKm >= 0.05 && timeSec > 0 ? timeSec / distKm : 0;

  const points = simplifyTrackPoints(allRawPoints, 450);
  const kmMarkers = computeKmMarkers(segments);

  return {
    format: "gpx",
    name: routeName,
    totalDistanceM,
    timeSec,
    timeMode: defaultMode,
    activityTimeSec,
    movingTimeSec,
    elapsedTimeSec,
    avgPaceSec,
    points,
    kmMarkers,
    pointCount: allRawPoints.length
  };
}

// ============================================================================
// Pure-JS Zero-Dependency Garmin/Coros/Strava .FIT Binary Protocol Parser
// Mendukung chained FIT files, Session (18), Lap (19), Record (20), Course (31), Activity (34)
// ============================================================================
const FIT_EPOCH_MS = Date.UTC(1989, 11, 31, 0, 0, 0);
const SEMICIRCLE_TO_DEG = 180 / 2147483648;

function readFitFieldValue(buf, offset, size, baseType, isBE) {
  if (offset + size > buf.length) return null;
  const typeNum = baseType & 0x1f;

  if (typeNum === 7) {
    let end = offset;
    const limit = offset + size;
    while (end < limit && buf[end] !== 0) end += 1;
    return buf.subarray(offset, end).toString("utf-8").trim();
  }

  if (typeNum === 0 || typeNum === 2 || typeNum === 13) {
    if (size !== 1) return null;
    const v = buf.readUInt8(offset);
    return v === 0xff ? null : v;
  }
  if (typeNum === 10) {
    if (size !== 1) return null;
    const v = buf.readUInt8(offset);
    return v === 0x00 ? null : v;
  }
  if (typeNum === 1) {
    if (size !== 1) return null;
    const v = buf.readInt8(offset);
    return v === 0x7f ? null : v;
  }
  if (typeNum === 3) {
    if (size !== 2) return null;
    const v = isBE ? buf.readInt16BE(offset) : buf.readInt16LE(offset);
    return v === 0x7fff ? null : v;
  }
  if (typeNum === 4) {
    if (size !== 2) return null;
    const v = isBE ? buf.readUInt16BE(offset) : buf.readUInt16LE(offset);
    return v === 0xffff ? null : v;
  }
  if (typeNum === 11) {
    if (size !== 2) return null;
    const v = isBE ? buf.readUInt16BE(offset) : buf.readUInt16LE(offset);
    return v === 0x0000 ? null : v;
  }
  if (typeNum === 5) {
    if (size !== 4) return null;
    const v = isBE ? buf.readInt32BE(offset) : buf.readInt32LE(offset);
    return v === 0x7fffffff ? null : v;
  }
  if (typeNum === 6) {
    if (size !== 4) return null;
    const v = isBE ? buf.readUInt32BE(offset) : buf.readUInt32LE(offset);
    return v === 0xffffffff ? null : v;
  }
  if (typeNum === 12) {
    if (size !== 4) return null;
    const v = isBE ? buf.readUInt32BE(offset) : buf.readUInt32LE(offset);
    return v === 0x00000000 ? null : v;
  }
  if (typeNum === 8) {
    if (size !== 4) return null;
    const v = isBE ? buf.readFloatBE(offset) : buf.readFloatLE(offset);
    return Number.isFinite(v) ? v : null;
  }
  if (typeNum === 9) {
    if (size !== 8) return null;
    const v = isBE ? buf.readDoubleBE(offset) : buf.readDoubleLE(offset);
    return Number.isFinite(v) ? v : null;
  }

  return null;
}

export async function parseFitBuffer(buffer, fallbackName = "Rute FIT") {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 14) {
    throw new Error("File FIT terlalu kecil atau rusak.");
  }

  const rawPoints = [];
  let courseName = "";

  let sessionDistM = 0;
  let sessionMovingSec = 0;
  let sessionTimerSec = 0;
  let sessionElapsedSec = 0;
  let sessionAvgSpeed = 0;

  let lapDistM = 0;
  let lapMovingSec = 0;
  let lapTimerSec = 0;
  let lapElapsedSec = 0;

  let activityTimerSec = 0;
  let maxRecordDistM = 0;

  let fileOffset = 0;
  let parsedAtLeastOneChunk = false;

  while (fileOffset + 12 <= buf.length) {
    const headerSize = buf.readUInt8(fileOffset);
    if (headerSize < 12 || fileOffset + headerSize > buf.length) break;

    const sig = buf.subarray(fileOffset + 8, fileOffset + 12).toString("ascii");
    if (sig !== ".FIT") {
      if (!parsedAtLeastOneChunk) {
        throw new Error("Signature file bukan format .FIT standar.");
      }
      break;
    }

    parsedAtLeastOneChunk = true;
    const dataSize = buf.readUInt32LE(fileOffset + 4);
    const dataStart = fileOffset + headerSize;
    const dataEnd =
      dataSize > 0
        ? Math.min(buf.length, dataStart + dataSize)
        : Math.max(dataStart, buf.length - 2);

    const localDefs = new Map();
    let lastTimestamp = 0;
    let offset = dataStart;

    while (offset < dataEnd) {
      const recHeader = buf.readUInt8(offset);
      offset += 1;

      const isCompressedTs = (recHeader & 0x80) !== 0;

      if (!isCompressedTs && (recHeader & 0x40) !== 0) {
        const hasDevData = (recHeader & 0x20) !== 0;
        const localMsgType = recHeader & 0x0f;

        if (offset + 5 > dataEnd) break;
        const architecture = buf.readUInt8(offset + 1);
        const isBE = architecture === 1;
        const globalMsgNum = isBE ? buf.readUInt16BE(offset + 2) : buf.readUInt16LE(offset + 2);
        const numFields = buf.readUInt8(offset + 4);
        offset += 5;

        const fields = [];
        for (let i = 0; i < numFields && offset + 3 <= dataEnd; i += 1) {
          fields.push({
            num: buf.readUInt8(offset),
            size: buf.readUInt8(offset + 1),
            baseType: buf.readUInt8(offset + 2)
          });
          offset += 3;
        }

        let devDataSize = 0;
        if (hasDevData && offset < dataEnd) {
          const numDevFields = buf.readUInt8(offset);
          offset += 1;
          for (let i = 0; i < numDevFields && offset + 3 <= dataEnd; i += 1) {
            devDataSize += buf.readUInt8(offset + 1);
            offset += 3;
          }
        }

        localDefs.set(localMsgType, { globalMsgNum, isBE, fields, devDataSize });
        continue;
      }

      let localMsgType;
      let compressedTsValue = null;

      if (isCompressedTs) {
        localMsgType = (recHeader >> 5) & 0x03;
        const timeOffset = recHeader & 0x1f;
        if (timeOffset >= (lastTimestamp & 0x1f)) {
          lastTimestamp = (lastTimestamp & ~0x1f) + timeOffset;
        } else {
          lastTimestamp = (lastTimestamp & ~0x1f) + timeOffset + 32;
        }
        compressedTsValue = lastTimestamp;
      } else {
        localMsgType = recHeader & 0x0f;
      }

      const def = localDefs.get(localMsgType);
      if (!def) break;

      const msgNum = def.globalMsgNum;
      const isInterested =
        msgNum === 20 || msgNum === 18 || msgNum === 19 || msgNum === 31 || msgNum === 34;

      let lat = null;
      let lng = null;
      let recTs = compressedTsValue;
      let recDist = null;
      let recCad = null;
      let recSpeed = null;
      let sDist = null;
      let sMoving = null;
      let sTimer = null;
      let sElapsed = null;
      let sSpeed = null;
      let sEnhSpeed = null;
      let aTimer = null;

      for (const f of def.fields) {
        if (offset + f.size > dataEnd) {
          offset = dataEnd;
          break;
        }

        if (isInterested) {
          const val = readFitFieldValue(buf, offset, f.size, f.baseType, def.isBE);
          if (val !== null) {
            if (msgNum === 20) {
              if (f.num === 0) lat = val * SEMICIRCLE_TO_DEG;
              else if (f.num === 1) lng = val * SEMICIRCLE_TO_DEG;
              else if (f.num === 4) recCad = val;
              else if (f.num === 5) recDist = val / 100;
              else if (f.num === 6 || f.num === 73) recSpeed = val / 1000;
              else if (f.num === 253) {
                recTs = val;
                lastTimestamp = val;
              }
            } else if (msgNum === 18) {
              if (f.num === 7) sElapsed = val / 1000;
              else if (f.num === 8) sTimer = val / 1000;
              else if (f.num === 9) sDist = val / 100;
              else if (f.num === 14) sSpeed = val / 1000;
              else if (f.num === 59) sMoving = val / 1000;
              else if (f.num === 124) sEnhSpeed = val / 1000;
              else if (f.num === 253) lastTimestamp = val;
            } else if (msgNum === 19) {
              if (f.num === 7) sElapsed = val / 1000;
              else if (f.num === 8) sTimer = val / 1000;
              else if (f.num === 9) sDist = val / 100;
              else if (f.num === 52) sMoving = val / 1000;
              else if (f.num === 253) lastTimestamp = val;
            } else if (msgNum === 31) {
              if (f.num === 5 && typeof val === "string" && val) {
                courseName = val;
              }
            } else if (msgNum === 34) {
              if (f.num === 0) aTimer = val / 1000;
              else if (f.num === 253) lastTimestamp = val;
            }
          }
        } else if (f.num === 253 && f.size === 4) {
          const val = readFitFieldValue(buf, offset, f.size, f.baseType, def.isBE);
          if (val !== null) lastTimestamp = val;
        }

        offset += f.size;
      }

      offset += def.devDataSize;

      if (msgNum === 20) {
        if (recDist !== null && Number.isFinite(recDist) && recDist > maxRecordDistM) {
          maxRecordDistM = recDist;
        }
        if (lat !== null && lng !== null && isValidLatLng(lat, lng)) {
          const timeMs = recTs !== null && recTs > 0 ? FIT_EPOCH_MS + recTs * 1000 : null;
          rawPoints.push({ lat, lng, timeMs, cad: recCad, speed: recSpeed });
        }
      } else if (msgNum === 18) {
        if (sDist !== null && sDist > 0) sessionDistM += sDist;
        if (sMoving !== null && sMoving > 0) sessionMovingSec += sMoving;
        if (sTimer !== null && sTimer > 0) sessionTimerSec += sTimer;
        if (sElapsed !== null && sElapsed > 0) sessionElapsedSec += sElapsed;
        if (sEnhSpeed !== null && sEnhSpeed > 0) sessionAvgSpeed = sEnhSpeed;
        else if (sSpeed !== null && sSpeed > 0 && sessionAvgSpeed === 0) sessionAvgSpeed = sSpeed;
      } else if (msgNum === 19) {
        if (sDist !== null && sDist > 0) lapDistM += sDist;
        if (sMoving !== null && sMoving > 0) lapMovingSec += sMoving;
        if (sTimer !== null && sTimer > 0) lapTimerSec += sTimer;
        if (sElapsed !== null && sElapsed > 0) lapElapsedSec += sElapsed;
      } else if (msgNum === 34) {
        if (aTimer !== null && aTimer > activityTimerSec) activityTimerSec = aTimer;
      }
    }

    if (dataSize === 0) break;
    fileOffset = dataStart + dataSize + 2;
  }

  const ptStats = rawPoints.length >= 2
    ? computeAccurateStatsFromSegments([rawPoints])
    : { totalDistanceM: 0, activityTimeSec: 0, movingTimeSec: 0, elapsedTimeSec: 0 };

  const totalDistanceM =
    sessionDistM > 0
      ? sessionDistM
      : lapDistM > 0
        ? lapDistM
        : maxRecordDistM > 0
          ? maxRecordDistM
          : ptStats.totalDistanceM;

  const activityTimeSec = Math.round(
    sessionTimerSec > 0
      ? sessionTimerSec
      : activityTimerSec > 0
        ? activityTimerSec
        : lapTimerSec > 0
          ? lapTimerSec
          : ptStats.activityTimeSec
  );

  const movingTimeSec = Math.round(
    sessionMovingSec > 0
      ? sessionMovingSec
      : lapMovingSec > 0
        ? lapMovingSec
        : ptStats.movingTimeSec > 0
          ? ptStats.movingTimeSec
          : activityTimeSec
  );

  const elapsedTimeSec = Math.round(
    sessionElapsedSec > 0
      ? sessionElapsedSec
      : lapElapsedSec > 0
        ? lapElapsedSec
        : ptStats.elapsedTimeSec || activityTimeSec
  );

  // Di file FIT sportwatch, Activity/Timer Time (field 8) adalah durasi resmi yang tampil di aplikasi jam
  const timeMode = activityTimeSec > 0 ? "activity" : "moving";
  const timeSec = activityTimeSec > 0 ? activityTimeSec : movingTimeSec > 0 ? movingTimeSec : elapsedTimeSec;

  const distKm = totalDistanceM / 1000;
  let avgPaceSec = 0;
  if (distKm >= 0.05 && timeSec > 0) {
    avgPaceSec = timeSec / distKm;
  } else if (sessionAvgSpeed > 0.2) {
    avgPaceSec = 1000 / sessionAvgSpeed;
  }

  const cleanFallback = String(fallbackName || "Rute FIT").replace(/\.(gpx|fit)$/i, "").trim();
  const routeName = String(courseName || cleanFallback || "Rute FIT").trim().slice(0, 64);

  const points = simplifyTrackPoints(rawPoints, 450);
  const kmMarkers = computeKmMarkers([rawPoints]);

  if (totalDistanceM <= 0 && points.length < 2) {
    throw new Error("File FIT tidak memiliki data jarak atau koordinat GPS.");
  }

  return {
    format: "fit",
    name: routeName,
    totalDistanceM,
    timeSec,
    timeMode,
    activityTimeSec: activityTimeSec || timeSec,
    movingTimeSec: movingTimeSec || timeSec,
    elapsedTimeSec: elapsedTimeSec || timeSec,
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
