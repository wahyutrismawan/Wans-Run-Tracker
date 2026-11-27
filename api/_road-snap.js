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

async function fetchJsonWithTimeout(url, timeoutMs = 2400) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "WansRunTracker/7.0" }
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
 * Koreksi titik GPS agar melintasi jalan/trotoar saja:
 * - Jika selisih ke jalan/trotoar <= 8 meter -> toleransi trotoar (tetap pakai titik asli)
 * - Jika meleset > 8 meter sampai 150 meter (misal melompat ke atas gedung) -> tarik/snap ke jalan/trotoar terdekat
 */
export async function snapPointToRoadOrSidewalk(lat, lng) {
  const url = `https://router.project-osrm.org/nearest/v1/foot/${lng},${lat}?number=1`;
  const data = await fetchJsonWithTimeout(url, 2200);

  const wp = data?.waypoints?.[0];
  if (!wp || !Array.isArray(wp.location) || wp.location.length < 2) {
    return { lat, lng, snapped: false };
  }

  const snappedLng = Number(wp.location[0]);
  const snappedLat = Number(wp.location[1]);
  const offsetM = Number(wp.distance);

  if (!Number.isFinite(snappedLat) || !Number.isFinite(snappedLng) || !Number.isFinite(offsetM)) {
    return { lat, lng, snapped: false };
  }

  // Toleransi meleset sedikit di trotoar (<= 8 meter)
  if (offsetM <= 8) {
    return { lat, lng, snapped: false };
  }

  // Jika melenceng ke gedung/area dalam (> 8m dan <= 150m), koreksi ke jalan/trotoar terdekat
  if (offsetM <= 150) {
    return { lat: snappedLat, lng: snappedLng, snapped: true };
  }

  return { lat, lng, snapped: false };
}

/**
 * Menyesuaikan segmen perpindahan antar titik dengan arah jalan/trotoar (OSRM foot route)
 * agar garis rute tidak memotong lurus melewati atas gedung di tikungan.
 */
export async function alignSegmentToRoad(prevLat, prevLng, rawLat, rawLng) {
  // 1. Koreksi titik tujuan jika meleset ke atas gedung
  const target = await snapPointToRoadOrSidewalk(rawLat, rawLng);
  const straightDist = haversineMeters(prevLat, prevLng, target.lat, target.lng);

  // Jika perpindahan pendek (< 22m) atau sangat jauh (> 900m), cukup pakai titik yang sudah dikoreksi
  if (straightDist < 22 || straightDist > 900) {
    return {
      finalLat: target.lat,
      finalLng: target.lng,
      points: [{ lat: target.lat, lng: target.lng }],
      distanceM: straightDist
    };
  }

  // 2. Tarik geometri arah jalan/trotoar dari titik sebelumnya ke titik baru
  const routeUrl =
    `https://router.project-osrm.org/route/v1/foot/${prevLng},${prevLat};${target.lng},${target.lat}` +
    `?overview=simplified&geometries=geojson&steps=false`;
  const data = await fetchJsonWithTimeout(routeUrl, 2400);
  const route = data?.routes?.[0];
  const coords = route?.geometry?.coordinates;
  const routeDist = Number(route?.distance);

  if (
    Array.isArray(coords) &&
    coords.length >= 2 &&
    Number.isFinite(routeDist) &&
    routeDist > 0 &&
    // Validasi: tolak jika rute memutar terlalu jauh (misal jalan satu arah/jembatan memutar ekstrem)
    routeDist <= straightDist * 1.65 + 40
  ) {
    // Ambil titik lanjutan setelah titik awal (maks 18 titik per segmen agar database hemat)
    let pathPts = coords.slice(1).map(([cLng, cLat]) => ({
      lat: Number(cLat),
      lng: Number(cLng)
    }));

    if (pathPts.length > 18) {
      const step = Math.ceil(pathPts.length / 18);
      const sampled = [];
      for (let i = 0; i < pathPts.length - 1; i += step) {
        sampled.push(pathPts[i]);
      }
      sampled.push(pathPts[pathPts.length - 1]);
      pathPts = sampled;
    }

    const lastPt = pathPts[pathPts.length - 1];
    return {
      finalLat: lastPt.lat,
      finalLng: lastPt.lng,
      points: pathPts,
      distanceM: routeDist
    };
  }

  return {
    finalLat: target.lat,
    finalLng: target.lng,
    points: [{ lat: target.lat, lng: target.lng }],
    distanceM: straightDist
  };
}
