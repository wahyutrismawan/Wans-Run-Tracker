const PRIMARY_FOOT_OSRM = "https://routing.openstreetmap.de/routed-foot";
const FALLBACK_OSRM = "https://router.project-osrm.org";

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

async function fetchJsonWithTimeout(url, timeoutMs = 2200, fetchOptions = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...fetchOptions,
      signal: controller.signal,
      headers: {
        "User-Agent": "WansRunTracker/10.7",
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
 * Cek cepat apakah koordinat berada di area hutan / taman / lapangan terbuka (bukan gedung).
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
    1500,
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
 * Ambil hingga 3 kandidat jalan/trotoar/jalur taman terdekat.
 * Menggunakan server OSRM Pedestrian asli (routing.openstreetmap.de/routed-foot) terlebih dahulu
 * agar jalur taman, trotoar, dan jalan satu arah tetap terbaca akurat, lalu fallback ke project-osrm.org.
 */
async function getNearestRoadCandidates(lat, lng, maxOffsetM = 110) {
  let data = await fetchJsonWithTimeout(
    `${PRIMARY_FOOT_OSRM}/nearest/v1/foot/${lng},${lat}?number=5`,
    1900
  );

  if (!Array.isArray(data?.waypoints) || data.waypoints.length === 0) {
    data = await fetchJsonWithTimeout(
      `${FALLBACK_OSRM}/nearest/v1/foot/${lng},${lat}?number=5`,
      1900
    );
  }

  if (!Array.isArray(data?.waypoints)) return [];

  const unique = [];
  for (const wp of data.waypoints) {
    if (!Array.isArray(wp?.location) || wp.location.length < 2) continue;
    const cLng = Number(wp.location[0]);
    const cLat = Number(wp.location[1]);
    const offsetM = Number(wp.distance);
    if (!Number.isFinite(cLat) || !Number.isFinite(cLng) || !Number.isFinite(offsetM)) continue;
    if (offsetM > maxOffsetM) continue;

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

async function queryOsrmRoute(baseUrl, fromLat, fromLng, toLat, toLng, timeoutMs = 2000) {
  const url =
    `${baseUrl}/route/v1/foot/${fromLng},${fromLat};${toLng},${toLat}` +
    `?overview=full&geometries=geojson&steps=false`;
  const data = await fetchJsonWithTimeout(url, timeoutMs);
  const route = data?.routes?.[0];
  const coords = route?.geometry?.coordinates;
  const routeDist = Number(route?.distance);

  if (!Array.isArray(coords) || coords.length < 2 || !Number.isFinite(routeDist) || routeDist <= 0) {
    return null;
  }
  return { coords, routeDist };
}

/**
 * Ambil rute jalan kaki:
 * 1. Coba OSRM Pedestrian asli (bebas larangan satu arah mobil & mendukung jalur taman/jembatan penyeberangan).
 * 2. Jika gagal/timeout -> fallback ke project-osrm.org.
 * 3. Jika project-osrm.org memutar jauh (karena grafik mobil terkena oneway=yes saat pelari lawan arah),
 *    otomatis cek rute terbalik (to -> from) lalu balik urutan koordinatnya agar tetap nempel di jalan yang sama!
 */
async function fetchFootRoute(fromLat, fromLng, toLat, toLng, straightM) {
  const primary = await queryOsrmRoute(PRIMARY_FOOT_OSRM, fromLat, fromLng, toLat, toLng, 2000);
  if (primary && primary.routeDist <= straightM * 2.5 + 45) {
    return primary;
  }

  const fbFwd = await queryOsrmRoute(FALLBACK_OSRM, fromLat, fromLng, toLat, toLng, 1900);
  if (fbFwd && fbFwd.routeDist <= straightM * 1.9 + 35) {
    return fbFwd;
  }

  // Cek arah sebaliknya untuk mengatasi jalan oneway=yes saat pelari berlari melawan arah kendaraan
  const fbRev = await queryOsrmRoute(FALLBACK_OSRM, toLat, toLng, fromLat, fromLng, 1700);
  if (fbRev && (!fbFwd || fbRev.routeDist < fbFwd.routeDist)) {
    return {
      coords: [...fbRev.coords].reverse(),
      routeDist: fbRev.routeDist
    };
  }

  return primary || fbFwd || null;
}

export async function snapPointToRoadOrSidewalk(lat, lng) {
  const candidates = await getNearestRoadCandidates(lat, lng, 110);
  if (candidates.length === 0) {
    return { lat, lng, snapped: false, offsetM: 0 };
  }

  const best = candidates[0];
  if (best.offsetM > 45) {
    const inGreen = await isInsideParkOrForest(lat, lng);
    if (inGreen) {
      return { lat, lng, snapped: false, offsetM: best.offsetM, inGreen: true };
    }
  }

  return { lat: best.lat, lng: best.lng, snapped: true, offsetM: best.offsetM };
}

/**
 * Merapikan segmen perpindahan agar mengikuti jalan/trotoar, anti-tembus gedung,
 * anti-stuck di jalan satu arah / taman / saat server OSRM lambat, dan aman saat Resume.
 */
export async function alignSegmentToRoad(prevLat, prevLng, rawLat, rawLng, prev2 = null, options = {}) {
  const stuckSec = Math.max(0, Number(options?.stuckSec || 0));
  const forceRecover = Boolean(options?.forceRecover);
  const canGracefulFallback = forceRecover || stuckSec >= 22;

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
  const candidates = await getNearestRoadCandidates(rawLat, rawLng, 110);

  // Jika tidak ada jalan/setapak dalam 110m (atau OSRM sedang down/timeout)
  if (candidates.length === 0) {
    if (rawStraightDist <= 160) {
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
    // Anti-Stuck: jika pelari memang sudah berpindah cukup lama/jauh atau baru resume saat OSRM down
    if (canGracefulFallback && rawStraightDist <= 2500) {
      return {
        rejected: false,
        finalLat: rawLat,
        finalLng: rawLng,
        points: [{ lat: rawLat, lng: rawLng }],
        distanceM: rawStraightDist
      };
    }
    return { rejected: true, finalLat: prevLat, finalLng: prevLng, points: [], distanceM: 0 };
  }

  // Jika jauh dari jalan (> 45m) dan benar-benar di dalam taman/hutan -> izinkan jalur bebas
  if (candidates[0].offsetM > 45 && rawStraightDist <= 150) {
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

  // 2. Uji rute jalan ke kandidat terdekat secara efisien
  let bestChoice = null;
  const maxStraightAllowed = canGracefulFallback ? 4500 : 1800;

  for (let idx = 0; idx < candidates.length; idx += 1) {
    const cand = candidates[idx];
    const straightToCand = haversineMeters(prevLat, prevLng, cand.lat, cand.lng);

    if (straightToCand < 6) {
      if (idx === 0 || cand.offsetM <= 35) {
        return { rejected: true, finalLat: prevLat, finalLng: prevLng, points: [], distanceM: 0 };
      }
      continue;
    }

    if (straightToCand > maxStraightAllowed) continue;

    // Anti GPS bounce mundur tajam pada jarak pendek (< 28m) kecuali saat pemulihan/resume
    if (!canGracefulFallback && prevBearing !== null && straightToCand < 28) {
      const candBearing = calcBearing(prevLat, prevLng, cand.lat, cand.lng);
      if (angleDiffDeg(prevBearing, candBearing) > 150) {
        continue;
      }
    }

    const routed = await fetchFootRoute(prevLat, prevLng, cand.lat, cand.lng, straightToCand);
    if (!routed) continue;

    const { coords, routeDist } = routed;

    // Izinkan tikungan & belokan nyata; longgarkan sedikit saat pemulihan setelah tertahan
    const ratioCap = canGracefulFallback ? 3.2 : 2.6;
    const maxAllowedRouteDist = Math.min(5500, straightToCand * ratioCap + 60);
    if (routeDist > maxAllowedRouteDist) {
      continue;
    }

    let headingPenalty = 0;
    if (!canGracefulFallback && prevBearing !== null && coords.length >= 2) {
      const startSegBearing = calcBearing(coords[0][1], coords[0][0], coords[1][1], coords[1][0]);
      const diff = angleDiffDeg(prevBearing, startSegBearing);
      if (diff > 125 && routeDist < 80) {
        headingPenalty = 40;
      }
    }

    const score = routeDist + cand.offsetM * 1.75 + headingPenalty;

    if (!bestChoice || score < bestChoice.score) {
      bestChoice = { score, cand, coords, routeDist, straightToCand };
    }

    if (idx === 0 && cand.offsetM <= 25 && routeDist <= straightToCand * 1.32 + 15 && headingPenalty === 0) {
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

    if (pathPts.length > 24) {
      const step = Math.ceil(pathPts.length / 24);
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

  // 3. Fallback taman/hutan jika tidak ada rute jalan yang cocok
  if (rawStraightDist <= 160) {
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

  // 4. ANTI-STUCK RECOVERY:
  // Jika sudah tertahan >= 22 detik (atau baru klik Lanjutkan/Resume) dan rute OSRM gagal/terputus di peta OSM
  // (mis. jembatan penyeberangan/gerbang belum tersambung di OSM), langsung snap ke titik jalan terdekat
  // agar tracking TIDAK PERNAH membeku selamanya!
  if (canGracefulFallback) {
    const bestCand = candidates[0];
    const snapDist = haversineMeters(prevLat, prevLng, bestCand.lat, bestCand.lng);
    if (snapDist >= 6 && snapDist <= 4500) {
      return {
        rejected: false,
        finalLat: bestCand.lat,
        finalLng: bestCand.lng,
        points: [{ lat: bestCand.lat, lng: bestCand.lng }],
        distanceM: snapDist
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
