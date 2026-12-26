import crypto from "node:crypto";
import { parseMp4HeaderBuffer } from "./mp4-header-parser.js";
import {
  extractBibsFromFilename,
  extractBibDigits,
  extractTimeFromFilename,
  normalizeBibCode
} from "./bib-parser.js";

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const HEADER_RANGE_BYTES = 131072; // 128 KB (bytes=0-131071)

let cachedServiceToken = null;
let cachedServiceTokenExpMs = 0;

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function getServiceAccountCreds() {
  const rawJson = String(process.env.GDRIVE_SERVICE_ACCOUNT_JSON || "").trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed?.client_email && parsed?.private_key) {
        return {
          client_email: String(parsed.client_email).trim(),
          private_key: String(parsed.private_key).replace(/\\n/g, "\n")
        };
      }
    } catch {
      // Fallback: try base64-encoded JSON
      try {
        const decoded = Buffer.from(rawJson, "base64").toString("utf8");
        const parsed = JSON.parse(decoded);
        if (parsed?.client_email && parsed?.private_key) {
          return {
            client_email: String(parsed.client_email).trim(),
            private_key: String(parsed.private_key).replace(/\\n/g, "\n")
          };
        }
      } catch {}
    }
  }

  const email = String(process.env.GDRIVE_CLIENT_EMAIL || "").trim();
  const key = String(process.env.GDRIVE_PRIVATE_KEY || "").trim().replace(/\\n/g, "\n");
  if (email && key) {
    return { client_email: email, private_key: key };
  }
  return null;
}

async function getServiceAccountAccessToken(creds) {
  const nowMs = Date.now();
  if (cachedServiceToken && nowMs < cachedServiceTokenExpMs - 60000) {
    return cachedServiceToken;
  }

  const nowSec = Math.floor(nowMs / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claimSet = base64UrlEncode(
    JSON.stringify({
      iss: creds.client_email,
      scope: "https://www.googleapis.com/auth/drive.readonly",
      aud: "https://oauth2.googleapis.com/token",
      exp: nowSec + 3600,
      iat: nowSec
    })
  );

  const unsignedJwt = `${header}.${claimSet}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsignedJwt);
  signer.end();
  const signature = base64UrlEncode(signer.sign(creds.private_key));
  const assertion = `${unsignedJwt}.${signature}`;

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    }).toString()
  });

  const tokenJson = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(
      `Gagal autentikasi Service Account Google Drive: ${tokenJson.error_description || tokenJson.error || tokenRes.status}`
    );
  }

  cachedServiceToken = tokenJson.access_token;
  cachedServiceTokenExpMs = nowMs + (Number(tokenJson.expires_in) || 3500) * 1000;
  return cachedServiceToken;
}

export async function resolveDriveAuth() {
  const creds = getServiceAccountCreds();
  if (creds) {
    const accessToken = await getServiceAccountAccessToken(creds);
    return { mode: "service_account", accessToken, apiKey: "" };
  }
  const apiKey = String(process.env.GDRIVE_API_KEY || process.env.GOOGLE_DRIVE_API_KEY || "").trim();
  if (apiKey) {
    return { mode: "api_key", accessToken: "", apiKey };
  }
  throw new Error(
    "Kredensial Google Drive belum diatur di Vercel Environment Variables. Tambahkan GDRIVE_API_KEY (untuk folder publik) atau GDRIVE_SERVICE_ACCOUNT_JSON."
  );
}

async function driveFetch(url, auth, extraHeaders = {}, timeoutMs = 12000) {
  const finalUrl = new URL(url);
  const headers = { ...extraHeaders };
  if (auth.mode === "service_account" && auth.accessToken) {
    headers.Authorization = `Bearer ${auth.accessToken}`;
  } else if (auth.apiKey) {
    finalUrl.searchParams.set("key", auth.apiKey);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(finalUrl.toString(), { headers, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function isVideoDriveFile(f) {
  const mime = String(f?.mimeType || "").toLowerCase();
  const name = String(f?.name || "").toLowerCase();
  if (mime.startsWith("video/")) return true;
  return /\.(mp4|mov|m4v)$/i.test(name);
}

/**
 * Baca daftar semua file video MP4/MOV di folder Google Drive (termasuk subfolder Spot hingga kedalaman maxDepth).
 */
export async function listDriveVideosRecursive(rootFolderId, auth, maxDepth = 3) {
  const allVideos = [];
  const queue = [{ folderId: rootFolderId, folderPath: "", depth: 0 }];
  const visitedFolders = new Set([rootFolderId]);

  while (queue.length > 0) {
    const { folderId, folderPath, depth } = queue.shift();
    let pageToken = "";

    do {
      const params = new URLSearchParams({
        q: `'${folderId.replace(/'/g, "\\'")}' in parents and trashed = false`,
        fields:
          "nextPageToken, files(id, name, mimeType, size, modifiedTime, createdTime, videoMediaMetadata(durationMillis))",
        pageSize: "1000",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true"
      });
      if (pageToken) params.set("pageToken", pageToken);

      const res = await driveFetch(`${DRIVE_API_BASE}/files?${params.toString()}`, auth, {}, 12000);
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = json?.error?.message || `HTTP ${res.status}`;
        throw new Error(`Google Drive files.list gagal: ${msg}`);
      }

      const files = Array.isArray(json.files) ? json.files : [];
      for (const f of files) {
        if (f.mimeType === "application/vnd.google-apps.folder") {
          if (depth < maxDepth && f.id && !visitedFolders.has(f.id)) {
            visitedFolders.add(f.id);
            const nextPath = folderPath ? `${folderPath} / ${f.name}` : String(f.name || "").trim();
            queue.push({ folderId: f.id, folderPath: nextPath, depth: depth + 1 });
          }
          continue;
        }
        if (isVideoDriveFile(f) && f.id) {
          allVideos.push({
            id: String(f.id),
            name: String(f.name || "").trim(),
            mimeType: String(f.mimeType || "video/mp4"),
            size: Number(f.size) || 0,
            modifiedTime: f.modifiedTime || null,
            createdTime: f.createdTime || null,
            driveDurationSec: f.videoMediaMetadata?.durationMillis
              ? Math.round((Number(f.videoMediaMetadata.durationMillis) / 1000) * 100) / 100
              : null,
            folderPath
          });
        }
      }

      pageToken = json.nextPageToken || "";
    } while (pageToken);
  }

  return allVideos;
}

/**
 * Ambil 128 KB pertama (Range: bytes=0-131071) file MP4 dari Google Drive lalu ekstrak metadata header-nya.
 * Jika moov tidak berada di depan (non-faststart), otomatis coba ambil 128 KB terakhir.
 */
export async function fetchAndParseDriveMp4Header(file, auth) {
  const mediaUrl = `${DRIVE_API_BASE}/files/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`;
  const rangeEnd = file.size > 0 ? Math.min(file.size - 1, HEADER_RANGE_BYTES - 1) : HEADER_RANGE_BYTES - 1;

  const res = await driveFetch(
    mediaUrl,
    auth,
    { Range: `bytes=0-${rangeEnd}` },
    10000
  );

  if (!res.ok && res.status !== 206) {
    throw new Error(`Range fetch gagal (HTTP ${res.status})`);
  }

  const headBuf = Buffer.from(await res.arrayBuffer());
  let parsed = parseMp4HeaderBuffer(headBuf);

  // Fallback untuk MP4 non-faststart yang meletakkan moov di akhir file
  if (!parsed.has_moov && file.size > HEADER_RANGE_BYTES) {
    const tailStart = Math.max(0, file.size - HEADER_RANGE_BYTES);
    const tailEnd = file.size - 1;
    try {
      const tailRes = await driveFetch(
        mediaUrl,
        auth,
        { Range: `bytes=${tailStart}-${tailEnd}` },
        9000
      );
      if (tailRes.ok || tailRes.status === 206) {
        const tailBuf = Buffer.from(await tailRes.arrayBuffer());
        const tailParsed = parseMp4HeaderBuffer(tailBuf);
        if (tailParsed.has_moov || tailParsed.bibs.length > 0 || tailParsed.lat != null) {
          parsed = tailParsed;
        }
      }
    } catch {
      // Abaikan error tail fallback, tetap lanjut dengan filename fallback
    }
  }

  return parsed;
}

function formatWibClockFromIso(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (!Number.isFinite(d.getTime())) return "";
  const wib = new Date(d.getTime() + 7 * 3600 * 1000);
  return wib.toISOString().slice(11, 19);
}

/**
 * Gabungkan metadata dari Header MP4 128 KB + Google Drive file info + parser nama file.
 */
export function buildIndexedVideoRows(eventId, driveFile, mp4Meta) {
  const filenameBibs = extractBibsFromFilename(driveFile.name);
  const metaBibs = Array.isArray(mp4Meta?.bibs) ? mp4Meta.bibs : [];
  const mergedBibs = Array.from(
    new Set([...metaBibs, ...filenameBibs].map((b) => normalizeBibCode(b)).filter((b) => b.length >= 2))
  );

  const recordedAt = mp4Meta?.creation_time || driveFile.createdTime || driveFile.modifiedTime || null;
  const capturedTime =
    formatWibClockFromIso(mp4Meta?.creation_time) ||
    extractTimeFromFilename(driveFile.name) ||
    formatWibClockFromIso(recordedAt);

  const durationSec = mp4Meta?.duration_sec || driveFile.driveDurationSec || null;
  const spotName = (mp4Meta?.spot || driveFile.folderPath || "").trim().slice(0, 100);
  const origName = (mp4Meta?.orig || driveFile.name || "").trim().slice(0, 140);
  const allBibsStr = mergedBibs.join(", ");

  const commonCols = {
    event_id: eventId,
    all_bibs: allBibsStr,
    bibs: mergedBibs,
    file_name: driveFile.name.slice(0, 140),
    orig_name: origName,
    spot_name: spotName || null,
    folder_path: driveFile.folderPath || null,
    gdrive_file_id: driveFile.id,
    captured_time: capturedTime,
    recorded_at: recordedAt,
    duration_sec: durationSec,
    lat: mp4Meta?.lat ?? null,
    lon: mp4Meta?.lon ?? null,
    file_size_bytes: driveFile.size || null,
    gdrive_modified_time: driveFile.modifiedTime || null,
    raw_meta: mp4Meta?.raw_meta || null
  };

  // Jika video belum punya BIB, tetap simpan 1 baris dengan bib_code = ""
  // agar tetap muncul di Pencarian Track GPX/FIT/TCX/KML & Galeri Manual Google Drive!
  const targetCodes = mergedBibs.length > 0 ? mergedBibs : [""];
  return {
    mergedBibs,
    hasGps: mp4Meta?.lat != null && mp4Meta?.lon != null,
    rows: targetCodes.map((code) => ({
      ...commonCols,
      bib_code: code,
      bib_digits: code ? extractBibDigits(code) : ""
    }))
  };
}

/**
 * Jalankan async mapper dengan concurrency terbatas agar aman untuk Vercel & quota Drive API.
 */
export async function mapWithConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let cursor = 0;

  async function runner() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  const workers = [];
  const count = Math.min(Math.max(1, concurrency), items.length);
  for (let i = 0; i < count; i += 1) {
    workers.push(runner());
  }
  await Promise.all(workers);
  return results;
}
