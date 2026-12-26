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

// ============================================================================
// GPX ROUTE-GUIDED PROJECTION & PATH TRACER
// Fokus mengikuti garis rute GPX aktif saat videografer memasang GPX:
// - Tetap mengizinkan lari maju, melawan arah (mundur/balik), dan menyeberang jalur.
// - Menarik kembali sinyal GPS yang melenceng jauh agar tidak keluar ke gedung/gang.
// ============================================================================
function normalizePolylineCoords(rawPts) {
  if (!Array.isArray(rawPts) || rawPts.length < 2) return [];
  const pts = [];
  for (const p of rawPts) {
    const lat = Array.isArray(p) ? Number(p[0]) : Number(p?.lat);
    const lng = Array.isArray(p) ? Number(p[1]) : Number(p?.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      pts.push([lat, lng]);
    }
  }
  return pts;
}

function precomputeCumDist(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i += 1) {
    cum.push(cum[i - 1] + haversineMeters(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]));
  }
  return cum;
}

function projectPointToPolyline(lat, lng, pts, cum, refDistAlong = null) {
  if (!pts || pts.length < 2) return null;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  const latScale = 111320;
  const lngScale = 111320 * cosLat;

  let minDistM = Infinity;
  const candidates = [];

  for (let i = 0; i < pts.length - 1; i += 1) {
    const ax = (pts[i][1] - lng) * lngScale;
    const ay = (pts[i][0] - lat) * latScale;
    const bx = (pts[i + 1][1] - lng) * lngScale;
    const by = (pts[i + 1][0] - lat) * latScale;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq < 1e-6 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
    const px = ax + t * dx;
    const py = ay + t * dy;
    const distM = Math.hypot(px, py);
    if (distM < minDistM) minDistM = distM;

    const projLat = pts[i][0] + t * (pts[i + 1][0] - pts[i][0]);
    const projLng = pts[i][1] + t * (pts[i + 1][1] - pts[i][1]);
    const segLen = cum[i + 1] - cum[i];
    candidates.push({
      lat: projLat,
      lng: projLng,
      distM,
      segIdx: i,
      t,
      distAlongM: cum[i] + t * segLen
    });
  }

  if (candidates.length === 0) return null;

  // Simpan semua kandidat dalam radius (minDistM + 30m) agar rute pulang-pergi di jalan sama
  // tetap memilih jalur yang kontinu dengan posisi sebelumnya!
  const near = candidates.filter((c) => c.distM <= minDistM + 30);

  if (refDistAlong !== null && Number.isFinite(refDistAlong)) {
    const totalLen = cum[cum.length - 1];
    const isLoop = haversineMeters(pts[0][0], pts[0][1], pts[pts.length - 1][0], pts[pts.length - 1][1]) <= 150;
    const alongGap = (c) => {
      const g = Math.abs(c.distAlongM - refDistAlong);
      return isLoop ? Math.min(g, totalLen - g) : g;
    };
    near.sort((a, b) => a.distM * 1.45 + alongGap(a) * 0.65 - (b.distM * 1.45 + alongGap(b) * 0.65));
  } else {
    near.sort((a, b) => a.distM - b.distM);
  }

  return near[0];
}

function slicePolylineLinear(pts, pA, pB) {
  const out = [{ lat: pA.lat, lng: pA.lng }];
  if (pB.distAlongM >= pA.distAlongM) {
    for (let idx = pA.segIdx + 1; idx <= pB.segIdx; idx += 1) {
      out.push({ lat: pts[idx][0], lng: pts[idx][1] });
    }
  } else {
    for (let idx = pA.segIdx; idx > pB.segIdx; idx -= 1) {
      out.push({ lat: pts[idx][0], lng: pts[idx][1] });
    }
  }
  out.push({ lat: pB.lat, lng: pB.lng });
  return out;
}

function slicePolylineSmart(pts, cum, pA, pB) {
  const totalLen = cum[cum.length - 1];
  const directDelta = pB.distAlongM - pA.distAlongM;
  const directAbs = Math.abs(directDelta);
  const isLoop =
    totalLen > 300 &&
    haversineMeters(pts[0][0], pts[0][1], pts[pts.length - 1][0], pts[pts.length - 1][1]) <= 150;

  if (isLoop && totalLen - directAbs < directAbs && totalLen - directAbs <= 900) {
    const startNode = { segIdx: 0, t: 0, lat: pts[0][0], lng: pts[0][1], distAlongM: 0 };
    const endNode = {
      segIdx: pts.length - 2,
      t: 1,
      lat: pts[pts.length - 1][0],
      lng: pts[pts.length - 1][1],
      distAlongM: totalLen
    };
    if (directDelta > 0) {
      const part1 = slicePolylineLinear(pts, pA, startNode);
      const part2 = slicePolylineLinear(pts, endNode, pB);
      return { points: [...part1, ...part2.slice(1)], distanceM: totalLen - directAbs };
    }
    const part1 = slicePolylineLinear(pts, pA, endNode);
    const part2 = slicePolylineLinear(pts, startNode, pB);
    return { points: [...part1, ...part2.slice(1)], distanceM: totalLen - directAbs };
  }

  return { points: slicePolylineLinear(pts, pA, pB), distanceM: directAbs };
}

function findBestRouteSnapForPoint(lat, lng, routePolylines) {
  if (!Array.isArray(routePolylines) || routePolylines.length === 0) return null;
  let best = null;
  for (const rawPoly of routePolylines) {
    const pts = normalizePolylineCoords(rawPoly);
    if (pts.length < 2) continue;
    const cum = precomputeCumDist(pts);
    const proj = projectPointToPolyline(lat, lng, pts, cum, null);
    if (proj && (!best || proj.distM < best.distM)) {
      best = proj;
    }
  }
  return best;
}

function tryAlignAlongGpxRoutes(prevLat, prevLng, rawLat, rawLng, routePolylines, options = {}) {
  if (!Array.isArray(routePolylines) || routePolylines.length === 0) return null;
  const forceRecover = Boolean(options?.forceRecover);
  const stuckSec = Math.max(0, Number(options?.stuckSec || 0));

  let bestMatch = null;
  for (const rawPoly of routePolylines) {
    const pts = normalizePolylineCoords(rawPoly);
    if (pts.length < 2) continue;
    const cum = precomputeCumDist(pts);
    const pPrev = projectPointToPolyline(prevLat, prevLng, pts, cum, null);
    if (!pPrev) continue;

    // Proyeksi titik GPS baru dengan prioritas kontinuitas dari posisi sebelumnya
    const pCurr = projectPointToPolyline(rawLat, rawLng, pts, cum, pPrev.distAlongM);
    if (!pCurr) continue;

    const score = pPrev.distM + pCurr.distM;
    if (!bestMatch || score < bestMatch.score) {
      bestMatch = { pts, cum, pPrev, pCurr, score };
    }
  }

  if (!bestMatch) return null;

  const { pts, cum, pPrev, pCurr } = bestMatch;

  // Jika pelari benar-benar berada jauh di luar area event GPX (> 420m dari garis GPX),
  // kembalikan null agar tetap memakai OSRM jalan normal (misal GPX event lama belum dimatikan).
  if (pPrev.distM > 260 && pCurr.distM > 420) {
    return null;
  }

  // Pelari berada di koridor GPX (atau GPS sempat melenceng jauh hingga 420m saat sebelumnya di rute GPX):
  // Arahkan paksa kembali ke garis rute GPX!
  if (pPrev.distM <= 260 && pCurr.distM <= 420) {
    const sliced = slicePolylineSmart(pts, cum, pPrev, pCurr);
    const routeDist = sliced.distanceM;

    // Jika perubahan sepanjang rute GPX sangat kecil (< 6m), berarti hanya drift samping / diam
    if (routeDist < 6) {
      return {
        rejected: true,
        finalLat: prevLat,
        finalLng: prevLng,
        points: [],
        distanceM: 0,
        gpxGuided: true
      };
    }

    // Tolak lonjakan ekstrem sepanjang rute (misal GPS melompat ke ujung rute lain > 1500m dalam sekejap)
    const maxJump = forceRecover || stuckSec >= 30 ? 3500 : 1200;
    if (routeDist > maxJump) {
      return {
        rejected: true,
        finalLat: prevLat,
        finalLng: prevLng,
        points: [],
        distanceM: 0,
        gpxGuided: true
      };
    }

    const cleanPts = simplifyPath(sliced.points, 2.5);
    let pathPts = cleanPts.slice(1);

    // Jika titik terlalu rapat/panjang, sampling rapi maks 24 titik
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
        distanceM: routeDist,
        gpxGuided: true
      };
    }
  }

  return null;
}

async function fetchJsonWithTimeout(url, timeoutMs = 2200, fetchOptions = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...fetchOptions,
      signal: controller.signal,
      headers: {
        "User-Agent": "WansRunTracker/13.0",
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

async function isOpenCorridorOrRailway(lat, lng) {
  const latStr = lat.toFixed(6);
  const lngStr = lng.toFixed(6);
  const query =
    `[out:json][timeout:3];` +
    `(` +
    `way(around:30,${latStr},${lngStr})["railway"~"^(rail|light_rail|subway|tram|narrow_gauge|monorail|disused|abandoned|preserved|construction)$"];` +
    `way(around:45,${latStr},${lngStr})["leisure"~"^(park|garden|nature_reserve|recreation_ground|pitch|track|playground|stadium|sports_centre|fitness_station)$"];` +
    `relation(around:45,${latStr},${lngStr})["leisure"~"^(park|garden|nature_reserve|recreation_ground|stadium|sports_centre)$"];` +
    `way(around:40,${latStr},${lngStr})["sport"~"^(running|athletics|multi|fitness|soccer)$"];` +
    `way(around:30,${latStr},${lngStr})["highway"~"^(track|footway|path|cycleway|pedestrian)$"];` +
    `way(around:45,${latStr},${lngStr})["landuse"~"^(forest|grass|meadow|recreation_ground|village_green|orchard|railway|greenfield|allotments)$"];` +
    `relation(around:45,${latStr},${lngStr})["landuse"~"^(forest|grass|meadow|recreation_ground|village_green)$"];` +
    `way(around:45,${latStr},${lngStr})["natural"~"^(wood|grassland|scrub|heath|beach|sand)$"];` +
    `way(around:9,${latStr},${lngStr})["building"];` +
    `);out tags 15;`;

  const data = await fetchJsonWithTimeout(
    "https://overpass-api.de/api/interpreter",
    2400,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `data=${encodeURIComponent(query)}`
    }
  );

  if (!Array.isArray(data?.elements) || data.elements.length === 0) {
    return false;
  }

  let hasOpenCorridor = false;
  let hasBuilding = false;
  for (const el of data.elements) {
    const tags = el?.tags || {};
    if (tags.building) hasBuilding = true;
    if (tags.railway || tags.leisure || tags.sport || tags.highway || tags.landuse || tags.natural) {
      hasOpenCorridor = true;
    }
  }

  return hasOpenCorridor && !hasBuilding;
}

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

async function fetchFootRoute(fromLat, fromLng, toLat, toLng, straightM) {
  const primary = await queryOsrmRoute(PRIMARY_FOOT_OSRM, fromLat, fromLng, toLat, toLng, 2000);
  if (primary && primary.routeDist <= straightM * 2.5 + 45) {
    return primary;
  }

  const fbFwd = await queryOsrmRoute(FALLBACK_OSRM, fromLat, fromLng, toLat, toLng, 1900);
  if (fbFwd && fbFwd.routeDist <= straightM * 1.9 + 35) {
    return fbFwd;
  }

  const fbRev = await queryOsrmRoute(FALLBACK_OSRM, toLat, toLng, fromLat, fromLng, 1700);
  if (fbRev && (!fbFwd || fbRev.routeDist < fbFwd.routeDist)) {
    return {
      coords: [...fbRev.coords].reverse(),
      routeDist: fbRev.routeDist
    };
  }

  return primary || fbFwd || null;
}

export async function snapPointToRoadOrSidewalk(lat, lng, routePolylines = []) {
  // 0. Jika ada rute GPX aktif dan titik berada dalam radius 220m dari garis GPX -> langsung fokuskan ke rute GPX!
  if (Array.isArray(routePolylines) && routePolylines.length > 0) {
    const gpxSnap = findBestRouteSnapForPoint(lat, lng, routePolylines);
    if (gpxSnap && gpxSnap.distM <= 220) {
      return { lat: gpxSnap.lat, lng: gpxSnap.lng, snapped: true, offsetM: gpxSnap.distM, gpxGuided: true };
    }
  }

  const candidates = await getNearestRoadCandidates(lat, lng, 110);
  if (candidates.length === 0) {
    return { lat, lng, snapped: false, offsetM: 0 };
  }

  const best = candidates[0];
  if (best.offsetM > 20) {
    const inOpenCorridor = await isOpenCorridorOrRailway(lat, lng);
    if (inOpenCorridor) {
      return { lat, lng, snapped: false, offsetM: best.offsetM, inGreen: true };
    }
  }

  return { lat: best.lat, lng: best.lng, snapped: true, offsetM: best.offsetM };
}

export async function alignSegmentToRoad(prevLat, prevLng, rawLat, rawLng, prev2 = null, options = {}) {
  const stuckSec = Math.max(0, Number(options?.stuckSec || 0));
  const forceRecover = Boolean(options?.forceRecover);
  const routePolylines = Array.isArray(options?.routePolylines) ? options.routePolylines : [];
  const canGracefulFallback = forceRecover || stuckSec >= 22;

  const rawStraightDist = haversineMeters(prevLat, prevLng, rawLat, rawLng);
  if (rawStraightDist < 6) {
    return { rejected: true, finalLat: prevLat, finalLng: prevLng, points: [], distanceM: 0 };
  }

  // 0. PRIORITAS UTAMA SAAT RUTE GPX AKTIF:
  //    Fokuskan pelacakan mengikuti garis rute GPX (bisa maju, melawan arah, atau menyeberang jalur,
  //    dan jika GPS melenceng jauh otomatis ditarik kembali ke garis rute GPX!).
  if (routePolylines.length > 0) {
    const gpxResult = tryAlignAlongGpxRoutes(prevLat, prevLng, rawLat, rawLng, routePolylines, options);
    if (gpxResult) {
      return gpxResult;
    }
  }

  const hasPrevHeading =
    prev2 &&
    Number.isFinite(prev2.lat) &&
    Number.isFinite(prev2.lng) &&
    haversineMeters(prev2.lat, prev2.lng, prevLat, prevLng) >= 6;

  const prevBearing = hasPrevHeading
    ? calcBearing(prev2.lat, prev2.lng, prevLat, prevLng)
    : null;

  // 1. Ambil kandidat jalan/setapak terdekat dari titik GPS baru
  const candidates = await getNearestRoadCandidates(rawLat, rawLng, 110);

  if (candidates.length === 0) {
    if (rawStraightDist <= 350) {
      const inGreen = await isOpenCorridorOrRailway(rawLat, rawLng);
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

  if (candidates[0].offsetM > 20 && rawStraightDist <= 350) {
    const inGreen = await isOpenCorridorOrRailway(rawLat, rawLng);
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

    if (!canGracefulFallback && prevBearing !== null && straightToCand < 28) {
      const candBearing = calcBearing(prevLat, prevLng, cand.lat, cand.lng);
      if (angleDiffDeg(prevBearing, candBearing) > 150) {
        continue;
      }
    }

    const routed = await fetchFootRoute(prevLat, prevLng, cand.lat, cand.lng, straightToCand);
    if (!routed) continue;

    const { coords, routeDist } = routed;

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

  if (rawStraightDist <= 350) {
    const inGreen = await isOpenCorridorOrRailway(rawLat, rawLng);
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
