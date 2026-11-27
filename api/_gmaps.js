export function isValidLatLng(lat, lng) {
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

export function isAllowedGoogleMapsUrl(urlStr) {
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

export function cleanPlaceLabel(raw) {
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

export async function resolveGoogleMapsUrl(startUrl) {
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

export function parseRawCoordsAndLabel(input) {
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

export async function resolveCoordsAndLabel(input) {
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
