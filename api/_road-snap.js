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

// Douglas-Peucker simplification agar garis lurus di jalan benar-benar mulus tanpa kriting
function simplifyPath(points, toleranceM = 3.5) {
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

async function fetchJsonWithTimeout(url, timeoutMs = 2600) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "WansRunTracker/9.0" }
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
 * Tarik titik GPS ke as/jalur jalan terdekat dengan memperhatikan arah lari (bearing)
 * sehingga tidak melompat menyeberang jalur / masuk ke gedung.
 */
export async function snapPointToRoadOrSidewalk(lat, lng, prevBearing = null) {
  const bearingParam =
    prevBearing !== null && Number.isFinite(prevBearing)
      ? `&bearings=${Math.round(prevBearing)},50`
      : "";

  const url = `https://router.project-osrm.org/nearest/v1/foot/${lng},${lat}?number=3${bearingParam}`;
  let data = await fetchJsonWithTimeout(url, 2200);

  // Fallback tanpa bearing jika bearing terlalu ketat
  if (!data?.waypoints?.length && bearingParam) {
    data = await fetchJsonWithTimeout(
      `https://router.project-osrm.org/nearest/v1/foot/${lng},${lat}?number=1`,
      2000
    );
  }

  const wp = data?.waypoints?.[0];
  if (!wp || !Array.isArray(wp.location) || wp.location.length < 2) {
    return { lat, lng, snapped: false, offsetM: 0 };
  }

  const snappedLng = Number(wp.location[0]);
  const snappedLat = Number(wp.location[1]);
  const offsetM = Number(wp.distance);

  if (!Number.isFinite(snappedLat) || !Number.isFinite(snappedLng) || !Number.isFinite(offsetM)) {
    return { lat, lng, snapped: false, offsetM: 0 };
  }

  // Selalu rapikan ke jalur jalan jika berada dalam radius 120m (menghilangkan efek kriting ±3-10m)
  if (offsetM <= 120) {
    return { lat: snappedLat, lng: snappedLng, snapped: true, offsetM };
  }

  return { lat, lng, snapped: false, offsetM };
}

/**
 * Merapikan segmen perpindahan mengikuti alur lurus jalan:
 * 1. Menggunakan arah lari sebelumnya (prev2 -> prev1) agar tidak menyeberang jalur / putar balik.
 * 2. Menolak GPS bounce mundur-maju (zig-zag > 135° pada jarak pendek < 35m).
 * 3. Menggunakan OSRM foot route dengan continue_straight=true + bearings.
 * 4. Menolak detour/penyeberangan tak wajar (rasio jarak rute > 1.35x garis lurus).
 * 5. Menyederhanakan geometri dengan Douglas-Peucker (3.5m) agar garis lurus rapi & tidak kriting.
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

  // 1. Snap titik tujuan ke jalur jalan sesuai arah gerak
  const target = await snapPointToRoadOrSidewalk(rawLat, rawLng, prevBearing);
  const straightDist = haversineMeters(prevLat, prevLng, target.lat, target.lng);

  // Abaikan pergeseran sangat kecil (< 8m) agar titik tidak menumpuk & kriting
  if (straightDist < 8) {
    return {
      rejected: true,
      finalLat: prevLat,
      finalLng: prevLng,
      points: [],
      distanceM: 0
    };
  }

  // 2. Anti GPS Bounce (zig-zag mundur tajam dalam jarak pendek < 35m)
  if (prevBearing !== null && straightDist < 35) {
    const newBearing = calcBearing(prevLat, prevLng, target.lat, target.lng);
    if (angleDiffDeg(prevBearing, newBearing) > 135) {
      return {
        rejected: true,
        finalLat: prevLat,
        finalLng: prevLng,
        points: [],
        distanceM: 0
      };
    }
  }

  // Jika jarak pendek (8m - 18m) dan sudah tersnap ke jalan, langsung tarik garis lurus rapi
  if (straightDist < 18 || straightDist > 900) {
    return {
      rejected: false,
      finalLat: target.lat,
      finalLng: target.lng,
      points: [{ lat: target.lat, lng: target.lng }],
      distanceM: straightDist
    };
  }

  // 3. OSRM Foot Route dengan continue_straight=true & bearings agar tetap lurus di jalur yang sama
  const bearingsQuery =
    prevBearing !== null
      ? `&bearings=${Math.round(prevBearing)},55;`
      : "";

  const routeUrl =
    `https://router.project-osrm.org/route/v1/foot/${prevLng},${prevLat};${target.lng},${target.lat}` +
    `?overview=full&geometries=geojson&steps=false&continue_straight=true${bearingsQuery}`;

  const data = await fetchJsonWithTimeout(routeUrl, 2500);
  const route = data?.routes?.[0];
  const coords = route?.geometry?.coordinates;
  const routeDist = Number(route?.distance);

  if (
    Array.isArray(coords) &&
    coords.length >= 2 &&
    Number.isFinite(routeDist) &&
    routeDist > 0 &&
    // Guard anti-menyeberang / anti-memutar blok: tolak jika rute lebih panjang > 35% dari garis lurus
    routeDist <= straightDist * 1.35 + 15
  ) {
    const fullPts = coords.map(([cLng, cLat]) => ({
      lat: Number(cLat),
      lng: Number(cLng)
    }));

    // Sederhanakan dengan Douglas-Peucker (toleransi 3.5m) supaya jalan lurus benar-benar lurus
    const cleanPts = simplifyPath(fullPts, 3.5);
    let pathPts = cleanPts.slice(1); // buang titik awal (sudah tersimpan sebelumnya)

    if (pathPts.length > 14) {
      const step = Math.ceil(pathPts.length / 14);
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
        distanceM: routeDist
      };
    }
  }

  // Fallback lurus rapi antar dua titik tersnap
  return {
    rejected: false,
    finalLat: target.lat,
    finalLng: target.lng,
    points: [{ lat: target.lat, lng: target.lng }],
    distanceM: straightDist
  };
}
