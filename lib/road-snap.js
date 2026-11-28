export function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function calcBearing(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

export function angleDiffDeg(a, b) {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

function perpDistMeters(pt, lineStart, lineEnd) {
  const latScale = 111320;
  const lngScale = 111320 * Math.cos((lineStart.lat * Math.PI) / 180);
  const x = (pt.lng - lineStart.lng) * lngScale;
  const y = (pt.lat - lineStart.lat) * latScale;
  const dx = (lineEnd.lng - lineStart.lng) * lngScale;
  const dy = (lineEnd.lat - lineStart.lat) * latScale;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(x, y);
  const t = Math.max(0, Math.min(1, (x * dx + y * dy) / lenSq));
  return Math.hypot(x - t * dx, y - t * dy);
}

// Douglas-Peucker simplification agar tikungan jalan rapi & jalan lurus mulus tanpa kriting
function simplifyPath(points, toleranceM = 3.0) {
  if (!Array.isArray(points) || points.length <= 2) return points;
  let maxDist = 0;
  let maxIdx = 0;
  const first = points[0];
  const last = points[points.length - 1];

  for (let i = 1; i < points.length - 1; i += 1) {
    const d = perpDistMeters(points[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }

  if (maxDist > toleranceM) {
    const left = simplifyPath(points.slice(0, maxIdx + 1), toleranceM);
    const right = simplifyPath(points.slice(maxIdx), toleranceM);
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

async function fetchJsonWithTimeout(url, timeoutMs = 2400, fetchOptions = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...fetchOptions,
      signal: controller.signal,
      headers: {
        "User-Agent": "WansRunTracker/10.5",
        ...(fetchOptions.headers || {})
      }
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cek cepat apakah koordinat berada di area hutan / taman / lapangan terbuka (bukan gedung)
 * Menggunakan Overpass dengan timeout ketat (1.5 detik) dan HANYA dipanggil sebagai fallback
 * ketika pelari bergerak di luar jaringan jalan/setapak OSRM.
 */
async function isInsideParkOrForest(lat, lng) {
  const query =
    `[out:json][timeout:2];` +
    `(` +
    `way(around:28,${lat.toFixed(6)},${lng.toFixed(6)})["leisure"~"^(park|garden|nature_reserve|recreation_ground|pitch|track|playground|stadium)$"];` +
    `relation(around:28,${lat.toFixed(6)},${lng.toFixed(6)})["leisure"~"^(park|garden|nature_reserve|recreation_ground)$"];` +
    `way(around:28,${lat.toFixed(6)},${lng.toFixed(6)})["landuse"~"^(forest|grass|meadow|recreation_ground|village_green|orchard)$"];` +
    `way(around:28,${lat.toFixed(6)},${lng.toFixed(6)})["natural"~"^(wood|grassland|scrub|heath|beach)$"];` +
    `way(around:12,${lat.toFixed(6)},${lng.toFixed(6)})["building"];` +
    `);out tags 10;`;

  const data = await fetchJsonWithTimeout(
    "https://overpass-api.de/api/interpreter",
    1600,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `data=${encodeURIComponent(query)}`
    }
  );

  if (!Array.isArray(data?.elements) || data.elements.length === 0) {
    return false;
  }

  let hasGreenArea = false;
  let hasBuilding = false;
  for (const el of data.elements) {
    const tags = el?.tags || {};
    if (tags.building) hasBuilding = true;
    if (tags.leisure || tags.landuse || tags.natural) hasGreenArea = true;
  }

  return hasGreenArea && !hasBuilding;
}

/**
 * Ambil hingga 5 kandidat jalan/trotoar/jalur taman terdekat dari OSRM.
 */
async function getNearestRoadCandidates(lat, lng, maxOffsetM = 95) {
  const url = `https://router.project-osrm.org/nearest/v1/foot/${lng},${lat}?number=5`;
  const data = await fetchJsonWithTimeout(url, 2200);
  if (!Array.isArray(data?.waypoints)) return [];

  const unique = [];
  for (const wp of data.waypoints) {
    if (!Array.isArray(wp?.location) || wp.location.length < 2) continue;
    const cLng = Number(wp.location[0]);
    const cLat = Number(wp.location[1]);
    const offsetM = Number(wp.distance);
    if (!Number.isFinite(cLat) || !Number.isFinite(cLng) || !Number.isFinite(offsetM)) continue;
    if (offsetM > maxOffsetM) continue;

    // Deduplikasi kandidat yang sangat berdekatan (< 10m)
    const isDup = unique.some((u) => haversineMeters(u.lat, u.lng, cLat, cLng) < 10);
    if (!isDup) {
      unique.push({
        lat: cLat,
        lng: cLng,
        offsetM,
        name: String(wp.name || "").trim()
      });
    }
    if (unique.length >= 3) break;
  }

  return unique;
}

async function fetchFootRoute(fromLat, fromLng, toLat, toLng) {
  const url =
    `https://router.project-osrm.org/route/v1/foot/${fromLng},${fromLat};${toLng},${toLat}` +
    `?overview=full&geometries=geojson&steps=false`;
  const data = await fetchJsonWithTimeout(url, 2300);
  const route = data?.routes?.[0];
  const coords = route?.geometry?.coordinates;
  const routeDist = Number(route?.distance);

  if (!Array.isArray(coords) || coords.length < 2 || !Number.isFinite(routeDist) || routeDist <= 0) {
    return null;
  }

  return { coords, routeDist };
}

/**
 * Tarik titik awal GPS ke jalan/trotoar terdekat (kecuali jika jauh di dalam taman/hutan).
 */
export async function snapPointToRoadOrSidewalk(lat, lng) {
  const candidates = await getNearestRoadCandidates(lat, lng, 95);
  if (candidates.length === 0) {
    return { lat, lng, snapped: false, offsetM: 0 };
  }

  const best = candidates[0];
  // Jika sangat jauh dari jalan (> 45m), cek apakah di dalam taman/hutan
  if (best.offsetM > 45) {
    const inGreen = await isInsideParkOrForest(lat, lng);
    if (inGreen) {
      return { lat, lng, snapped: false, offsetM: best.offsetM, inGreen: true };
    }
  }

  return { lat: best.lat, lng: best.lng, snapped: true, offsetM: best.offsetM };
}

/**
 * Merapikan segmen perpindahan agar SELALU mengikuti jalan/trotoar dan TIDAK menembus gedung:
 * 1. Mengevaluasi hingga 3 kandidat jalan terdekat -> mencegah zig-zag melompat ke jalan sejajar
 *    yang terpisah blok rumah/gedung (memilih jalan yang tersambung pendek secara kontinu).
 * 2. Mengizinkan tikungan L / belokan jalan nyata (hingga 2.4x garis lurus) menggunakan geometri jalan OSRM.
 * 3. TIDAK PERNAH menggambar garis lurus sembarangan menembus gedung ketika rute jalan gagal.
 * 4. Pengecualian khusus: jika pelari benar-benar berada di dalam hutan / taman terbuka,
 *    jalur bebas tetap diizinkan agar aktivitas trail/park run tetap mulus.
 */
export async function alignSegmentToRoad(prevLat, prevLng, rawLat, rawLng, prev2 = null) {
  const hasPrevHeading =
    prev2 &&
    Number.isFinite(prev2.lat) &&
    Number.isFinite(prev2.lng) &&
    haversineMeters(prev2.lat, prev2.lng, prevLat, prevLng) >= 6;

  const prevBearing = hasPrevHeading
    ? calcBearing(prev2.lat, prev2.lng, prevLat, prevLng)
    : null;

  const rawStraightDist = haversineMeters(prevLat, prevLng, rawLat, rawLng);
  if (rawStraightDist < 6) {
    return { rejected: true, finalLat: prevLat, finalLng: prevLng, points: [], distanceM: 0 };
  }

  // 1. Ambil kandidat jalan/setapak terdekat dari titik GPS baru
  const candidates = await getNearestRoadCandidates(rawLat, rawLng, 95);

  // Jika tidak ada jalan/setapak dalam 95m -> cek apakah sedang di hutan/taman
  if (candidates.length === 0) {
    if (rawStraightDist <= 140) {
      const inGreen = await isInsideParkOrForest(rawLat, rawLng);
      if (inGreen) {
        return {
          rejected: false,
          finalLat: rawLat,
          finalLng: rawLng,
          points: [{ lat: rawLat, lng: rawLng }],
          distanceM: rawStraightDist
        };
      }
    }
    return { rejected: true, finalLat: prevLat, finalLng: prevLng, points: [], distanceM: 0 };
  }

  // Jika sangat jauh dari jalan terdekat (> 45m) dan benar-benar di dalam taman/hutan -> izinkan jalur bebas
  if (candidates[0].offsetM > 45 && rawStraightDist <= 120) {
    const inGreen = await isInsideParkOrForest(rawLat, rawLng);
    if (inGreen) {
      return {
        rejected: false,
        finalLat: rawLat,
        finalLng: rawLng,
        points: [{ lat: rawLat, lng: rawLng }],
        distanceM: rawStraightDist
      };
    }
  }

  // 2. Uji rute jalan OSRM ke kandidat-kandidat terdekat agar tetap pada ruas jalan yang kontinu
  let bestChoice = null;

  for (let idx = 0; idx < candidates.length; idx += 1) {
    const cand = candidates[idx];
    const straightToCand = haversineMeters(prevLat, prevLng, cand.lat, cand.lng);

    // Jika titik snap ternyata hampir sama dengan posisi terakhir (< 6m) -> belum pindah bermakna
    if (straightToCand < 6) {
      // Kandidat terbaik ada di tempat yang sama -> berarti GPS cuma drift samping di jalan yang sama
      if (idx === 0 || cand.offsetM <= 35) {
        return { rejected: true, finalLat: prevLat, finalLng: prevLng, points: [], distanceM: 0 };
      }
      continue;
    }

    if (straightToCand > 950) continue;

    // Anti GPS bounce mundur tajam pada jarak pendek (< 30m)
    if (prevBearing !== null && straightToCand < 30) {
      const candBearing = calcBearing(prevLat, prevLng, cand.lat, cand.lng);
      if (angleDiffDeg(prevBearing, candBearing) > 145) {
        continue;
      }
    }

    const routed = await fetchFootRoute(prevLat, prevLng, cand.lat, cand.lng);
    if (!routed) continue;

    const { coords, routeDist } = routed;

    // Batas wajar rasio jalan:
    // - Jalan lurus: ~1.0x
    // - Tikungan 90° / L-turn: ~1.41x - 1.9x
    // - Melompat menyeberang blok gedung ke jalan sejajar: biasanya 3x - 8x (OTOMATIS DITOLAK!)
    const maxAllowedRouteDist = Math.min(1200, straightToCand * 2.45 + 45);
    if (routeDist > maxAllowedRouteDist) {
      continue;
    }

    // Cek konsistensi arah awal rute dengan bearing sebelumnya (penalti ringan jika putar balik)
    let headingPenalty = 0;
    if (prevBearing !== null && coords.length >= 2) {
      const startSegBearing = calcBearing(coords[0][1], coords[0][0], coords[1][1], coords[1][0]);
      const diff = angleDiffDeg(prevBearing, startSegBearing);
      if (diff > 120 && routeDist < 80) {
        headingPenalty = 45;
      }
    }

    // Skor gabungan: rute tersingkat di jaringan jalan + jarak snap ke GPS + penalti arah
    const score = routeDist + cand.offsetM * 1.85 + headingPenalty;

    if (!bestChoice || score < bestChoice.score) {
      bestChoice = { score, cand, coords, routeDist, straightToCand };
    }

    // Fast-path: jika kandidat #1 sudah sangat lurus & dekat (rasio <= 1.28 dan offset <= 22m), tidak perlu cek kandidat lain
    if (idx === 0 && cand.offsetM <= 22 && routeDist <= straightToCand * 1.28 + 12 && headingPenalty === 0) {
      break;
    }
  }

  if (bestChoice) {
    const fullPts = bestChoice.coords.map(([cLng, cLat]) => ({
      lat: Number(cLat),
      lng: Number(cLng)
    }));

    const cleanPts = simplifyPath(fullPts, 3.0);
    let pathPts = cleanPts.slice(1);

    if (pathPts.length > 20) {
      const step = Math.ceil(pathPts.length / 20);
      const sampled = [];
      for (let i = 0; i < pathPts.length - 1; i += step) {
        sampled.push(pathPts[i]);
      }
      sampled.push(pathPts[pathPts.length - 1]);
      pathPts = sampled;
    }

    if (pathPts.length > 0) {
      const lastPt = pathPts[pathPts.length - 1];
      return {
        rejected: false,
        finalLat: lastPt.lat,
        finalLng: lastPt.lng,
        points: pathPts,
        distanceM: bestChoice.routeDist
      };
    }
  }

  // Jika semua rute jalan ditolak (misal melompat menyeberang blok gedung),
  // cek apakah memang sedang di taman/hutan; jika BUKAN -> TOLAK agar tidak pernah tembus gedung!
  if (rawStraightDist <= 120) {
    const inGreen = await isInsideParkOrForest(rawLat, rawLng);
    if (inGreen) {
      return {
        rejected: false,
        finalLat: rawLat,
        finalLng: rawLng,
        points: [{ lat: rawLat, lng: rawLng }],
        distanceM: rawStraightDist
      };
    }
  }

  return {
    rejected: true,
    finalLat: prevLat,
    finalLng: prevLng,
    points: [],
    distanceM: 0
  };
}
