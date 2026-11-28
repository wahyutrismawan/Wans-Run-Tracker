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
 * Menghitung jarak & waktu apa adanya sesuai isi file (TANPA pemotongan filter kecepatan / filter < 0.5m).
 * - Jarak: menjumlahkan seluruh perpindahan titik di dalam setiap segmen (<trkseg>).
 * - Waktu: menjumlahkan durasi penuh (akhir - awal) dari setiap segmen (<trkseg>), sehingga:
 *   * Jika 1 segmen penuh -> sama persis dengan durasi file GPX.
 *   * Jika terbagi beberapa <trkseg> (jeda pause jam/aplikasi) -> otomatis mengikuti waktu aktif file.
 */
function computeExactStatsFromSegments(segments) {
  let totalDistanceM = 0;
  let segmentTimeSec = 0;
  let globalFirstTimeMs = null;
  let globalLastTimeMs = null;

  for (const seg of segments) {
    if (!Array.isArray(seg) || seg.length === 0) continue;

    let segFirstMs = null;
    let segLastMs = null;

    for (let i = 0; i < seg.length; i += 1) {
      const curr = seg[i];
      if (curr.timeMs != null && Number.isFinite(curr.timeMs)) {
        if (segFirstMs === null) segFirstMs = curr.timeMs;
        segLastMs = curr.timeMs;
        if (globalFirstTimeMs === null || curr.timeMs < globalFirstTimeMs) {
          globalFirstTimeMs = curr.timeMs;
        }
        if (globalLastTimeMs === null || curr.timeMs > globalLastTimeMs) {
          globalLastTimeMs = curr.timeMs;
        }
      }

      if (i === 0) continue;
      const prev = seg[i - 1];
      const dM = haversineMeters(prev.lat, prev.lng, curr.lat, curr.lng);
      // Hanya cegah data korup ekstrem (>50 km dalam 1 titik), tanpa memotong langkah kecil
      if (Number.isFinite(dM) && dM > 0 && dM <= 50000) {
        totalDistanceM += dM;
      }
    }

    if (segFirstMs !== null && segLastMs !== null && segLastMs > segFirstMs) {
      segmentTimeSec += (segLastMs - segFirstMs) / 1000;
    }
  }

  const elapsedTimeSec =
    globalFirstTimeMs !== null && globalLastTimeMs !== null && globalLastTimeMs > globalFirstTimeMs
      ? (globalLastTimeMs - globalFirstTimeMs) / 1000
      : 0;

  const finalTimeSec = segmentTimeSec > 0 ? segmentTimeSec : elapsedTimeSec;
  const distKm = totalDistanceM / 1000;
  const avgPaceSec = distKm >= 0.05 && finalTimeSec > 0 ? finalTimeSec / distKm : 0;

  return {
    totalDistanceM,
    movingTimeSec: Math.round(finalTimeSec),
    elapsedTimeSec: Math.round(elapsedTimeSec),
    timeSec: Math.round(finalTimeSec),
    avgPaceSec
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
    if (inner) {
      const tMatch = inner.match(/<time>([^<]+)<\/time>/i);
      if (tMatch && tMatch[1]) {
        const parsedT = Date.parse(tMatch[1].trim());
        if (Number.isFinite(parsedT)) timeMs = parsedT;
      }
      // Baca jarak kumulatif jika file GPX menyimpannya di dalam ekstensi titik
      const dMatch = inner.match(/<(?:[a-z0-9_-]+:)?distance>([0-9.]+)<\/(?:[a-z0-9_-]+:)?distance>/i);
      if (dMatch && dMatch[1]) {
        const dVal = Number(dMatch[1]);
        if (Number.isFinite(dVal) && dVal > maxEmbeddedDistM) {
          maxEmbeddedDistM = dVal;
        }
      }
    }
    pts.push({ lat, lng, timeMs });
  }
  return { pts, maxEmbeddedDistM };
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

  // Cek apakah GPX menyimpan ringkasan jarak/waktu resmi di level track/extensions (mis. gpxdata)
  let summaryDistM = 0;
  let summaryTimeSec = 0;
  const sumDistMatch = xml.match(/<(?:gpxdata|gpxx|ns\d):(?:total_?distance|distance)>([0-9.]+)<\//i);
  if (sumDistMatch && sumDistMatch[1]) {
    const v = Number(sumDistMatch[1]);
    if (Number.isFinite(v) && v > 0) summaryDistM = v;
  }
  const sumTimeMatch = xml.match(/<(?:gpxdata|gpxx|ns\d):(?:timerTime|totalTimerTime|elapsedTime)>([0-9.]+)<\//i);
  if (sumTimeMatch && sumTimeMatch[1]) {
    const v = Number(sumTimeMatch[1]);
    if (Number.isFinite(v) && v > 0) summaryTimeSec = v;
  }

  // Parse per <trkseg> agar batas jeda/segmen asli file GPX tetap akurat
  const segments = [];
  let maxPointDistM = 0;
  const segRegex = /<trkseg\b[^>]*>([\s\S]*?)<\/trkseg>/gi;
  let segMatch;
  while ((segMatch = segRegex.exec(xml)) !== null) {
    const { pts, maxEmbeddedDistM } = extractPointsFromXmlBlock(segMatch[1], "trkpt");
    if (maxEmbeddedDistM > maxPointDistM) maxPointDistM = maxEmbeddedDistM;
    if (pts.length > 0) segments.push(pts);
  }

  // Fallback jika tidak ada tag <trkseg> (langsung <trkpt> atau <rtept>)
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

  const stats = computeExactStatsFromSegments(segments);

  // Gunakan jarak embedded GPX hanya jika jelas bersatuan meter (mendekati jarak haversine)
  let totalDistanceM = stats.totalDistanceM;
  const candidateDist = maxPointDistM > 0 ? maxPointDistM : summaryDistM;
  if (candidateDist > 0 && stats.totalDistanceM > 0) {
    const ratio = candidateDist / stats.totalDistanceM;
    if (ratio >= 0.7 && ratio <= 1.3) {
      totalDistanceM = candidateDist;
    }
  } else if (candidateDist > 0 && stats.totalDistanceM === 0) {
    totalDistanceM = candidateDist;
  }

  const timeSec =
    stats.timeSec > 0
      ? stats.timeSec
      : summaryTimeSec > 0
        ? Math.round(summaryTimeSec)
        : 0;

  const distKm = totalDistanceM / 1000;
  const avgPaceSec = distKm >= 0.05 && timeSec > 0 ? timeSec / distKm : 0;

  const points = simplifyTrackPoints(allRawPoints, 450);
  const kmMarkers = computeKmMarkers(segments);

  return {
    format: "gpx",
    name: routeName,
    totalDistanceM,
    timeSec,
    movingTimeSec: timeSec,
    elapsedTimeSec: stats.elapsedTimeSec || timeSec,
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

  // Session (msg 18) totals
  let sessionDistM = 0;
  let sessionTimerSec = 0;
  let sessionElapsedSec = 0;
  let sessionAvgSpeed = 0;

  // Lap (msg 19) totals (fallback jika Session tidak ada)
  let lapDistM = 0;
  let lapTimerSec = 0;
  let lapElapsedSec = 0;

  // Activity (msg 34) total_timer_time
  let activityTimerSec = 0;

  // Record (msg 20) max cumulative distance
  let maxRecordDistM = 0;

  let fileOffset = 0;
  let parsedAtLeastOneChunk = false;

  // Loop mendukung chained FIT files (beberapa jam menyimpan Session di segmen FIT kedua)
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
        // Definition Message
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

      // Data Message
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
      let sDist = null;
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
              else if (f.num === 5) recDist = val / 100;
              else if (f.num === 253) {
                recTs = val;
                lastTimestamp = val;
              }
            } else if (msgNum === 18 || msgNum === 19) {
              if (f.num === 7) sElapsed = val / 1000;
              else if (f.num === 8) sTimer = val / 1000;
              else if (f.num === 9) sDist = val / 100;
              else if (f.num === 14) sSpeed = val / 1000;
              else if (f.num === 124) sEnhSpeed = val / 1000;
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
          rawPoints.push({ lat, lng, timeMs });
        }
      } else if (msgNum === 18) {
        if (sDist !== null && sDist > 0) sessionDistM += sDist;
        if (sTimer !== null && sTimer > 0) sessionTimerSec += sTimer;
        if (sElapsed !== null && sElapsed > 0) sessionElapsedSec += sElapsed;
        if (sEnhSpeed !== null && sEnhSpeed > 0) sessionAvgSpeed = sEnhSpeed;
        else if (sSpeed !== null && sSpeed > 0 && sessionAvgSpeed === 0) sessionAvgSpeed = sSpeed;
      } else if (msgNum === 19) {
        if (sDist !== null && sDist > 0) lapDistM += sDist;
        if (sTimer !== null && sTimer > 0) lapTimerSec += sTimer;
        if (sElapsed !== null && sElapsed > 0) lapElapsedSec += sElapsed;
      } else if (msgNum === 34) {
        if (aTimer !== null && aTimer > activityTimerSec) activityTimerSec = aTimer;
      }
    }

    // Maju ke chained FIT file berikutnya (+2 byte CRC) jika ada
    if (dataSize === 0) break;
    fileOffset = dataStart + dataSize + 2;
  }

  const ptStats = rawPoints.length >= 2
    ? computeExactStatsFromSegments([rawPoints])
    : { totalDistanceM: 0, movingTimeSec: 0, elapsedTimeSec: 0, timeSec: 0, avgPaceSec: 0 };

  // Prioritas jarak resmi dari file FIT: Session -> Lap -> Record Distance -> Haversine penuh
  const totalDistanceM =
    sessionDistM > 0
      ? sessionDistM
      : lapDistM > 0
        ? lapDistM
        : maxRecordDistM > 0
          ? maxRecordDistM
          : ptStats.totalDistanceM;

  // Prioritas waktu resmi dari file FIT: Session Timer -> Activity Timer -> Lap Timer -> Session Elapsed -> Durasi titik penuh
  const rawTimeSec =
    sessionTimerSec > 0
      ? sessionTimerSec
      : activityTimerSec > 0
        ? activityTimerSec
        : lapTimerSec > 0
          ? lapTimerSec
          : sessionElapsedSec > 0
            ? sessionElapsedSec
            : lapElapsedSec > 0
              ? lapElapsedSec
              : ptStats.timeSec;

  const timeSec = Math.round(rawTimeSec);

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
    movingTimeSec: timeSec,
    elapsedTimeSec: Math.round(sessionElapsedSec || lapElapsedSec || ptStats.elapsedTimeSec || timeSec),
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
