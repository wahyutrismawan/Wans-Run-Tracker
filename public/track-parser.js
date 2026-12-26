/**
 * Wans Run Tracker — Client-side Track Parser (.GPX, .FIT, .TCX, .KML) & Haversine Video Matcher
 * Mendukung perangkat Coros, Garmin, Suunto, Wahoo, Strava, dan Google Earth tanpa library eksternal.
 */
(function (globalScope) {
  "use strict";

  const FIT_EPOCH_MS = Date.UTC(1989, 11, 31, 0, 0, 0); // 1989-12-31T00:00:00Z
  const SEMICIRCLE_TO_DEG = 180 / Math.pow(2, 31);

  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function isValidCoord(lat, lon) {
    return (
      Number.isFinite(lat) &&
      Number.isFinite(lon) &&
      Math.abs(lat) <= 90 &&
      Math.abs(lon) <= 180 &&
      !(Math.abs(lat) < 0.0001 && Math.abs(lon) < 0.0001)
    );
  }

  function parseIsoMs(raw) {
    if (!raw) return null;
    const ms = Date.parse(String(raw).trim());
    return Number.isFinite(ms) ? ms : null;
  }

  function finalizeTrack(format, fileName, rawPoints) {
    const points = [];
    let cumM = 0;
    let prev = null;
    let hasTimestamps = false;
    let startTimeMs = null;
    let endTimeMs = null;

    for (const p of rawPoints) {
      const lat = Number(p.lat);
      const lon = Number(p.lon);
      if (!isValidCoord(lat, lon)) continue;

      const timeMs = Number.isFinite(p.timeMs) ? p.timeMs : null;
      if (timeMs !== null) {
        hasTimestamps = true;
        if (startTimeMs === null || timeMs < startTimeMs) startTimeMs = timeMs;
        if (endTimeMs === null || timeMs > endTimeMs) endTimeMs = timeMs;
      }

      if (prev) {
        const d = haversineMeters(prev.lat, prev.lon, lat, lon);
        if (Number.isFinite(d) && d < 2000) {
          cumM += d;
        }
      }

      const pt = { lat, lon, timeMs, cumKm: cumM / 1000 };
      points.push(pt);
      prev = pt;
    }

    if (points.length === 0) {
      throw new Error(`Tidak ditemukan titik koordinat GPS valid di file ${fileName}.`);
    }

    return {
      format,
      fileName,
      points,
      hasTimestamps,
      totalKm: Math.round((cumM / 1000) * 100) / 100,
      startTimeMs,
      endTimeMs
    };
  }

  // ==================== 1. GPX PARSER ====================
  function parseGpxText(xmlText, fileName) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, "application/xml");
    let nodes = Array.from(doc.getElementsByTagName("trkpt"));
    if (nodes.length === 0) nodes = Array.from(doc.getElementsByTagName("rtept"));
    if (nodes.length === 0) nodes = Array.from(doc.getElementsByTagName("wpt"));

    const pts = [];
    for (const el of nodes) {
      const lat = Number(el.getAttribute("lat"));
      const lon = Number(el.getAttribute("lon"));
      const timeEl = el.getElementsByTagName("time")[0];
      const timeMs = timeEl ? parseIsoMs(timeEl.textContent) : null;
      pts.push({ lat, lon, timeMs });
    }
    return finalizeTrack("gpx", fileName, pts);
  }

  // ==================== 2. TCX PARSER ====================
  function parseTcxText(xmlText, fileName) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, "application/xml");
    const nodes = Array.from(doc.getElementsByTagName("Trackpoint"));
    const pts = [];

    for (const tp of nodes) {
      const latEl = tp.getElementsByTagName("LatitudeDegrees")[0];
      const lonEl = tp.getElementsByTagName("LongitudeDegrees")[0];
      if (!latEl || !lonEl) continue;
      const lat = Number(latEl.textContent);
      const lon = Number(lonEl.textContent);
      const timeEl = tp.getElementsByTagName("Time")[0];
      const timeMs = timeEl ? parseIsoMs(timeEl.textContent) : null;
      pts.push({ lat, lon, timeMs });
    }
    return finalizeTrack("tcx", fileName, pts);
  }

  // ==================== 3. KML PARSER ====================
  function parseKmlText(xmlText, fileName) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, "application/xml");
    const pts = [];

    // Format A: gx:Track (memiliki pasangan <when> dan <gx:coord>)
    const gxTracks = Array.from(doc.getElementsByTagName("*")).filter(
      (el) => el.localName === "Track"
    );
    for (const trk of gxTracks) {
      const whens = [];
      const coords = [];
      for (const child of Array.from(trk.children)) {
        if (child.localName === "when") whens.push(parseIsoMs(child.textContent));
        if (child.localName === "coord") coords.push(String(child.textContent || "").trim());
      }
      const len = coords.length;
      for (let i = 0; i < len; i += 1) {
        const parts = coords[i].split(/\s+/);
        if (parts.length >= 2) {
          pts.push({
            lon: Number(parts[0]),
            lat: Number(parts[1]),
            timeMs: whens[i] ?? null
          });
        }
      }
    }

    // Format B: LineString / coordinates ("lon,lat,alt lon,lat,alt ...")
    if (pts.length === 0) {
      const coordEls = Array.from(doc.getElementsByTagName("*")).filter(
        (el) => el.localName === "coordinates"
      );
      for (const el of coordEls) {
        const tokens = String(el.textContent || "")
          .trim()
          .split(/\s+/);
        for (const tok of tokens) {
          const parts = tok.split(",");
          if (parts.length >= 2) {
            pts.push({
              lon: Number(parts[0]),
              lat: Number(parts[1]),
              timeMs: null
            });
          }
        }
      }
    }

    return finalizeTrack("kml", fileName, pts);
  }

  // ==================== 4. FIT BINARY PARSER (Coros / Garmin / Suunto / Wahoo) ====================
  function readFitFieldValue(view, offset, size, baseType, littleEndian) {
    if (offset + size > view.byteLength) return null;
    switch (baseType) {
      case 0x00: // enum
      case 0x02: // uint8
      case 0x0a: // uint8z
        return size >= 1 ? view.getUint8(offset) : null;
      case 0x01: // sint8
        return size >= 1 ? view.getInt8(offset) : null;
      case 0x83: // sint16
        return size >= 2 ? view.getInt16(offset, littleEndian) : null;
      case 0x84: // uint16
      case 0x8b: // uint16z
        return size >= 2 ? view.getUint16(offset, littleEndian) : null;
      case 0x85: // sint32
        return size >= 4 ? view.getInt32(offset, littleEndian) : null;
      case 0x86: // uint32
      case 0x8c: // uint32z
        return size >= 4 ? view.getUint32(offset, littleEndian) : null;
      case 0x88: // float32
        return size >= 4 ? view.getFloat32(offset, littleEndian) : null;
      case 0x89: // float64
        return size >= 8 ? view.getFloat64(offset, littleEndian) : null;
      default:
        return null;
    }
  }

  function parseFitArrayBuffer(arrayBuffer, fileName) {
    const view = new DataView(arrayBuffer);
    if (view.byteLength < 14) {
      throw new Error("File .FIT terlalu kecil atau rusak.");
    }

    const headerSize = view.getUint8(0);
    const dataSize = view.getUint32(4, true);
    const sig = String.fromCharCode(
      view.getUint8(8),
      view.getUint8(9),
      view.getUint8(10),
      view.getUint8(11)
    );
    if (sig !== ".FIT") {
      throw new Error("Header file .FIT tidak valid (signature bukan .FIT).");
    }

    const dataEnd = Math.min(view.byteLength, headerSize + dataSize);
    let offset = headerSize;

    const definitions = new Map(); // localMesgNum -> def
    let lastTimestampSec = null;
    const pts = [];

    while (offset < dataEnd) {
      const recordHeader = view.getUint8(offset);
      offset += 1;

      const isCompressedTs = (recordHeader & 0x80) !== 0;
      const isDefinition = !isCompressedTs && (recordHeader & 0x40) !== 0;
      const hasDevFields = isDefinition && (recordHeader & 0x20) !== 0;
      const localMesgNum = isCompressedTs ? (recordHeader >> 5) & 0x03 : recordHeader & 0x0f;

      if (isDefinition) {
        if (offset + 5 > dataEnd) break;
        offset += 1; // reserved
        const arch = view.getUint8(offset);
        offset += 1;
        const littleEndian = arch === 0;
        const globalMesgNum = view.getUint16(offset, littleEndian);
        offset += 2;
        const numFields = view.getUint8(offset);
        offset += 1;

        const fields = [];
        for (let i = 0; i < numFields; i += 1) {
          if (offset + 3 > dataEnd) break;
          const fieldDefNum = view.getUint8(offset);
          const size = view.getUint8(offset + 1);
          const baseType = view.getUint8(offset + 2);
          offset += 3;
          fields.push({ fieldDefNum, size, baseType });
        }

        let devBytesTotal = 0;
        if (hasDevFields && offset < dataEnd) {
          const numDevFields = view.getUint8(offset);
          offset += 1;
          for (let i = 0; i < numDevFields; i += 1) {
            if (offset + 3 > dataEnd) break;
            devBytesTotal += view.getUint8(offset + 1);
            offset += 3;
          }
        }

        definitions.set(localMesgNum, {
          globalMesgNum,
          littleEndian,
          fields,
          devBytesTotal
        });
        continue;
      }

      const def = definitions.get(localMesgNum);
      if (!def) {
        // Cannot recover without definition for this local message
        break;
      }

      let rawLat = null;
      let rawLon = null;
      let tsSec = null;

      if (isCompressedTs && lastTimestampSec !== null) {
        const timeOffset = recordHeader & 0x1f;
        const prevLow5 = lastTimestampSec & 0x1f;
        tsSec =
          timeOffset >= prevLow5
            ? (lastTimestampSec & ~0x1f) + timeOffset
            : (lastTimestampSec & ~0x1f) + 32 + timeOffset;
      }

      for (const f of def.fields) {
        if (offset + f.size > dataEnd) {
          offset = dataEnd;
          break;
        }
        if (def.globalMesgNum === 20) {
          // Record message
          if (f.fieldDefNum === 0) {
            const v = readFitFieldValue(view, offset, f.size, f.baseType, def.littleEndian);
            if (v !== null && v !== 0x7fffffff) rawLat = v * SEMICIRCLE_TO_DEG;
          } else if (f.fieldDefNum === 1) {
            const v = readFitFieldValue(view, offset, f.size, f.baseType, def.littleEndian);
            if (v !== null && v !== 0x7fffffff) rawLon = v * SEMICIRCLE_TO_DEG;
          } else if (f.fieldDefNum === 253) {
            const v = readFitFieldValue(view, offset, f.size, f.baseType, def.littleEndian);
            if (v !== null && v !== 0xffffffff && v > 0) tsSec = v;
          }
        } else if (f.fieldDefNum === 253) {
          const v = readFitFieldValue(view, offset, f.size, f.baseType, def.littleEndian);
          if (v !== null && v !== 0xffffffff && v > 0) lastTimestampSec = v;
        }
        offset += f.size;
      }

      offset += def.devBytesTotal;

      if (tsSec !== null) {
        lastTimestampSec = tsSec;
      }

      if (def.globalMesgNum === 20 && rawLat !== null && rawLon !== null) {
        pts.push({
          lat: rawLat,
          lon: rawLon,
          timeMs: lastTimestampSec !== null ? FIT_EPOCH_MS + lastTimestampSec * 1000 : null
        });
      }
    }

    return finalizeTrack("fit", fileName, pts);
  }

  async function parseTrackFile(file) {
    const name = String(file?.name || "track").trim();
    const ext = (name.split(".").pop() || "").toLowerCase();

    if (ext === "fit") {
      const ab = await file.arrayBuffer();
      return parseFitArrayBuffer(ab, name);
    }

    const text = await file.text();
    if (ext === "gpx" || text.includes("<gpx")) {
      return parseGpxText(text, name);
    }
    if (ext === "tcx" || text.includes("<TrainingCenterDatabase")) {
      return parseTcxText(text, name);
    }
    if (ext === "kml" || text.includes("<kml")) {
      return parseKmlText(text, name);
    }

    throw new Error("Format file tidak dikenali. Gunakan file .gpx, .fit, .tcx, atau .kml.");
  }

  /**
   * Cocokkan lintasan pelari dengan daftar video ber-metadata (lat, lon, recorded_at).
   * @param {object} track - hasil parseTrackFile()
   * @param {Array} videos - daftar video dari /api/event-videos
   * @param {object} options - { radiusM, timeDeltaSec, ignoreTime, clockOffsetSec }
   */
  function matchTrackWithVideos(track, videos, options = {}) {
    const radiusM = Math.max(10, Math.min(1000, Number(options.radiusM || 50)));
    const timeDeltaSec = Math.max(10, Math.min(1800, Number(options.timeDeltaSec || 120)));
    const ignoreTime = Boolean(options.ignoreTime) || !track?.hasTimestamps;
    const clockOffsetMs = (Number(options.clockOffsetSec) || 0) * 1000;

    const trackPts = Array.isArray(track?.points) ? track.points : [];
    if (trackPts.length === 0 || !Array.isArray(videos) || videos.length === 0) {
      return [];
    }

    // Hitung bounding box lintasan + margin radius untuk pre-filter ultra cepat
    let minLat = Infinity,
      maxLat = -Infinity,
      minLon = Infinity,
      maxLon = -Infinity;
    for (const p of trackPts) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }
    const latMargin = (radiusM + 40) / 111320;
    const midLatRad = (((minLat + maxLat) / 2) * Math.PI) / 180;
    const lonMargin = (radiusM + 40) / (111320 * Math.max(0.2, Math.cos(midLatRad)));

    const matched = [];

    for (const vid of videos) {
      const vLat = Number(vid.lat);
      const vLon = Number(vid.lon);
      if (!isValidCoord(vLat, vLon)) continue;

      // Bounding box skip
      if (
        vLat < minLat - latMargin ||
        vLat > maxLat + latMargin ||
        vLon < minLon - lonMargin ||
        vLon > maxLon + lonMargin
      ) {
        continue;
      }

      const rawVidMs = vid.recorded_at ? Date.parse(vid.recorded_at) : NaN;
      const vidMs = Number.isFinite(rawVidMs) ? rawVidMs + clockOffsetMs : null;
      const useTimeCheck = !ignoreTime && vidMs !== null;

      let best = null;
      for (let i = 0; i < trackPts.length; i += 1) {
        const pt = trackPts[i];
        // Quick lat/lon delta guard before haversine
        if (Math.abs(pt.lat - vLat) > latMargin || Math.abs(pt.lon - vLon) > lonMargin) {
          continue;
        }

        const distM = haversineMeters(pt.lat, pt.lon, vLat, vLon);
        if (distM > radiusM) continue;

        let deltaSec = null;
        if (useTimeCheck && pt.timeMs !== null) {
          deltaSec = Math.abs(pt.timeMs - vidMs) / 1000;
          if (deltaSec > timeDeltaSec) continue;
        }

        const spatialScore = Math.max(0, 1 - distM / radiusM);
        const timeScore =
          useTimeCheck && deltaSec !== null ? Math.max(0, 1 - deltaSec / timeDeltaSec) : 1;
        const combinedScore = useTimeCheck
          ? Math.round((spatialScore * 0.55 + timeScore * 0.45) * 100)
          : Math.round(spatialScore * 100);

        if (
          !best ||
          combinedScore > best.matchScore ||
          (combinedScore === best.matchScore && distM < best.distM)
        ) {
          best = {
            distM: Math.round(distM * 10) / 10,
            deltaSec: deltaSec !== null ? Math.round(deltaSec) : null,
            estKm: Math.round(pt.cumKm * 100) / 100,
            matchScore: Math.max(1, Math.min(100, combinedScore)),
            matchedTrackTimeMs: pt.timeMs
          };
        }
      }

      if (best) {
        matched.push({
          ...vid,
          match_score: best.matchScore,
          match_dist_m: best.distM,
          match_delta_sec: best.deltaSec,
          match_est_km: best.estKm
        });
      }
    }

    matched.sort((a, b) => {
      if (b.match_score !== a.match_score) return b.match_score - a.match_score;
      return a.match_dist_m - b.match_dist_m;
    });

    return matched;
  }

  globalScope.WansTrackParser = {
    haversineMeters,
    parseTrackFile,
    parseGpxText,
    parseTcxText,
    parseKmlText,
    parseFitArrayBuffer,
    matchTrackWithVideos
  };
})(window);
