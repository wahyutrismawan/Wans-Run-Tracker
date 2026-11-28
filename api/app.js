import { createClient } from "@supabase/supabase-js";
import { cleanupInactiveRunners } from "../lib/cleanup.js";
import { isValidLatLng, resolveCoordsAndLabel } from "../lib/gmaps.js";
import { parseActivityFile } from "../lib/activity-parser.js";

let cachedBotUsername = null;
let lastBotCheckMs = 0;

function getWibDateStr() {
  const now = new Date();
  const wib = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  return wib.toISOString().slice(0, 10);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function parseJsonBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body;
}

function getSupabaseAdmin() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !supabaseSecretKey) {
    return null;
  }
  return createClient(supabaseUrl, supabaseSecretKey, {
    auth: { persistSession: false }
  });
}

async function verifyVgToken(supabase, token) {
  if (!token) return null;
  const { data } = await supabase
    .from("videographer_auth")
    .select("telegram_id, access_token")
    .eq("access_token", token)
    .maybeSingle();
  return data || null;
}

async function getBotUsername() {
  if (process.env.TELEGRAM_BOT_USERNAME) {
    return process.env.TELEGRAM_BOT_USERNAME.replace(/^@/, "").trim();
  }
  if (cachedBotUsername && Date.now() - lastBotCheckMs < 3600000) {
    return cachedBotUsername;
  }
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const resp = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      signal: controller.signal
    });
    clearTimeout(timer);
    const json = await resp.json();
    if (json?.ok && json?.result?.username) {
      cachedBotUsername = String(json.result.username).trim();
      lastBotCheckMs = Date.now();
      return cachedBotUsername;
    }
  } catch (err) {
    console.error("getBotUsername error:", err?.message || err);
  }
  return cachedBotUsername;
}

function formatKmPrefix(rawKm) {
  const s = String(rawKm || "").trim();
  if (!s) return "";
  if (/^km\b/i.test(s)) {
    return s.replace(/^km\s*/i, "KM ").trim().slice(0, 20);
  }
  if (/^\d+([.,]\d+)?$/.test(s)) {
    return `KM ${s.replace(",", ".")}`;
  }
  return s.slice(0, 20);
}

function buildSpotLabel(kmRaw, placeRaw, autoLabel, fallbackLabel) {
  const kmPart = formatKmPrefix(kmRaw);
  const placePart = String(placeRaw || "").trim().slice(0, 50);

  let finalLabel = "";
  if (kmPart && placePart) {
    finalLabel = `${kmPart} · ${placePart}`;
  } else if (kmPart) {
    finalLabel = autoLabel ? `${kmPart} · ${autoLabel}` : kmPart;
  } else if (placePart) {
    finalLabel = placePart;
  } else if (autoLabel) {
    finalLabel = autoLabel;
  } else {
    finalLabel = fallbackLabel;
  }
  return finalLabel.slice(0, 68);
}

async function uploadPhotoViaTelegram(chatId, dataUrl) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !chatId || !dataUrl) return null;

  const match = String(dataUrl).match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) return null;

  const mime = match[1].toLowerCase() === "image/jpg" ? "image/jpeg" : match[1].toLowerCase();
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  const buffer = Buffer.from(match[2], "base64");

  if (buffer.length === 0 || buffer.length > 4 * 1024 * 1024) {
    throw new Error("Ukuran foto terlalu besar (maksimal 4MB).");
  }

  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("disable_notification", "true");
  form.append("caption", "📸 Foto outfit videografer diperbarui langsung dari website.");
  form.append("photo", new Blob([buffer], { type: mime }), `vg_outfit.${ext}`);

  const resp = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: "POST",
    body: form
  });
  const json = await resp.json().catch(() => null);
  if (!json?.ok || !Array.isArray(json.result?.photo) || json.result.photo.length === 0) {
    throw new Error(json?.description || "Gagal mengunggah foto ke server Telegram.");
  }

  return json.result.photo[json.result.photo.length - 1].file_id;
}

async function notifyVideographersTelegram(supabase, report) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;

  try {
    const { data: vgs } = await supabase
      .from("videographer_auth")
      .select("telegram_id")
      .limit(10);

    if (!Array.isArray(vgs) || vgs.length === 0) return;

    const text = [
      "<b>🚩 Laporan Anggota Komunitas Baru</b>",
      "",
      `• <b>Pelari Dilaporkan:</b> ${escapeHtml(report.reported_name)}${report.reported_bib ? ` (#${escapeHtml(report.reported_bib)})` : ""}`,
      `• <b>Komunitas:</b> ${escapeHtml(report.community)}`,
      `• <b>Pelapor:</b> ${escapeHtml(report.reporter_name || "Anggota Komunitas")}`,
      ...(report.reason ? [`• <b>Alasan:</b> <i>"${escapeHtml(report.reason)}"</i>`] : []),
      "",
      "Kamu bisa langsung mengeluarkan pelari ini dari komunitas lewat tombol di bawah atau dari Web Videografer:"
    ].join("\n");

    const replyMarkup = {
      inline_keyboard: [
        [
          { text: "🚫 Keluarkan dari Komunitas", callback_data: `vg_kick_comm_${report.id}` },
          { text: "✕ Abaikan", callback_data: `vg_dismiss_comm_${report.id}` }
        ]
      ]
    };

    for (const vg of vgs) {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: vg.telegram_id,
          text,
          parse_mode: "HTML",
          reply_markup: replyMarkup
        })
      }).catch(() => null);
    }
  } catch (err) {
    console.error("notifyVideographersTelegram error:", err);
  }
}

async function notifyRunnerCommunityRemoved(telegramId, oldCommunity) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !telegramId) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: telegramId,
        text: `ℹ️ Status komunitas <b>${escapeHtml(oldCommunity)}</b> pada profil kamu telah dihapus oleh videografer/admin. Kamu tetap bisa melakukan live tracking seperti biasa.`,
        parse_mode: "HTML"
      })
    });
  } catch {
    // silent fail
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const route = String(req.query?.route || "").trim().toLowerCase();

  try {
    // =========================================================================
    // 1. CONFIG (GET)
    // =========================================================================
    if (route === "config") {
      const supabaseUrl = process.env.SUPABASE_URL;
      const supabaseKey = process.env.SUPABASE_PUBLISHABLE_KEY;
      if (!supabaseUrl || !supabaseKey) {
        return res.status(500).json({
          error: "Environment variables SUPABASE_URL atau SUPABASE_PUBLISHABLE_KEY belum diatur di Vercel."
        });
      }
      const botUsername = await getBotUsername();
      return res.status(200).json({
        supabaseUrl,
        supabaseKey,
        botUsername: botUsername || null,
        version: "10.1"
      });
    }

    const supabase = getSupabaseAdmin();
    if (!supabase) {
      return res.status(500).json({
        error: "Konfigurasi SUPABASE_URL / SUPABASE_SECRET_KEY belum lengkap di Vercel."
      });
    }

    // =========================================================================
    // 2. VIEWER PROFILE (GET)
    // =========================================================================
    if (route === "viewer") {
      const uid = Number(req.query?.uid);
      if (!uid || !Number.isFinite(uid)) {
        return res.status(200).json({ profile: null });
      }
      const { data: profile } = await supabase
        .from("runner_profiles")
        .select("telegram_id, name, bib, category, community, gender")
        .eq("telegram_id", uid)
        .maybeSingle();
      return res.status(200).json({ profile: profile || null });
    }

    // =========================================================================
    // 3. CLEANUP INACTIVE / EXPIRED RUNNERS & VIDEOGRAPHERS (POST/GET)
    // =========================================================================
    if (route === "cleanup") {
      const result = await cleanupInactiveRunners(supabase);
      return res.status(200).json({ ok: !result.error, removed: result.removed });
    }

    // =========================================================================
    // 4. VIDEOGRAPHER LOGIN (PIN / TOKEN)
    // =========================================================================
    if (route === "vg-auth") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const body = parseJsonBody(req);
      const pin = typeof body?.pin === "string" ? body.pin.trim() : "";
      const token = typeof body?.token === "string" ? body.token.trim() : "";

      if (!pin && !token) {
        return res.status(400).json({ error: "Masukkan PIN untuk login." });
      }

      let authRow = null;
      if (token) {
        const { data, error } = await supabase
          .from("videographer_auth")
          .select("telegram_id, access_token, login_pin")
          .eq("access_token", token)
          .maybeSingle();
        if (error) return res.status(500).json({ error: "Gagal memverifikasi akses.", detail: error.message });
        authRow = data;
      } else {
        if (!/^\d{6}$/.test(pin)) {
          return res.status(400).json({ error: "PIN harus terdiri dari 6 digit angka." });
        }
        const { data, error } = await supabase
          .from("videographer_auth")
          .select("telegram_id, access_token, login_pin")
          .eq("login_pin", pin)
          .limit(1)
          .maybeSingle();
        if (error) return res.status(500).json({ error: "Gagal memeriksa PIN.", detail: error.message });
        authRow = data;
      }

      if (!authRow) {
        return res.status(401).json({
          error: token
            ? "Sesi login tidak valid atau kedaluwarsa. Silakan login ulang."
            : "PIN salah atau belum terdaftar."
        });
      }

      const { data: vg } = await supabase
        .from("videographers")
        .select("*")
        .eq("telegram_id", authRow.telegram_id)
        .maybeSingle();

      return res.status(200).json({
        ok: true,
        token: authRow.access_token,
        videographer: vg || {
          telegram_id: authRow.telegram_id,
          name: "Videografer",
          is_standby: false
        }
      });
    }

    // =========================================================================
    // 5. REPORT COMMUNITY IMPOSTOR (RUNNERS -> PUBLIC POST)
    // =========================================================================
    if (route === "report-community") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const body = parseJsonBody(req);
      const reportedId = Number(body?.reported_telegram_id);
      const reporterId = body?.reporter_telegram_id ? Number(body.reporter_telegram_id) : null;
      const reason = String(body?.reason || "").trim().slice(0, 200);

      if (!reportedId || !Number.isFinite(reportedId)) {
        return res.status(400).json({ error: "ID pelari yang dilaporkan tidak valid." });
      }
      if (reporterId && reportedId === reporterId) {
        return res.status(400).json({ error: "Kamu tidak bisa melaporkan dirimu sendiri." });
      }

      const [{ data: targetRunner }, { data: targetProfile }, { data: reporterProfile }] = await Promise.all([
        supabase.from("runners").select("telegram_id, name, bib, community").eq("telegram_id", reportedId).maybeSingle(),
        supabase.from("runner_profiles").select("telegram_id, name, bib, community").eq("telegram_id", reportedId).maybeSingle(),
        reporterId
          ? supabase.from("runner_profiles").select("telegram_id, name, community").eq("telegram_id", reporterId).maybeSingle()
          : Promise.resolve({ data: null })
      ]);

      const target = targetRunner || targetProfile;
      if (!target || !String(target.community || "").trim()) {
        return res.status(404).json({ error: "Pelari ini sudah tidak terdaftar di komunitas mana pun." });
      }

      const community = String(target.community).trim();

      if (reporterId) {
        const { data: dup } = await supabase
          .from("community_reports")
          .select("id")
          .eq("reported_telegram_id", reportedId)
          .eq("reporter_telegram_id", reporterId)
          .eq("status", "pending")
          .maybeSingle();

        if (dup) {
          return res.status(200).json({
            ok: true,
            duplicate: true,
            message: "Laporan kamu sebelumnya untuk pelari ini sudah diterima dan menunggu tinjauan videografer."
          });
        }
      }

      const { data: inserted, error: insErr } = await supabase
        .from("community_reports")
        .insert({
          reported_telegram_id: reportedId,
          reported_name: target.name || "Pelari",
          reported_bib: target.bib || "",
          community,
          reporter_telegram_id: reporterId,
          reporter_name: reporterProfile?.name || "Pelari Komunitas",
          reason: reason || "Bukan anggota komunitas ini",
          status: "pending"
        })
        .select()
        .maybeSingle();

      if (insErr) {
        return res.status(500).json({ error: "Gagal mengirim laporan.", detail: insErr.message });
      }

      await notifyVideographersTelegram(supabase, inserted);
      return res.status(200).json({
        ok: true,
        report: inserted,
        message: "Laporan terkirim ke videografer untuk segera ditinjau."
      });
    }

    // =========================================================================
    // ROUTE KHUSUS VIDEOGRAPHER (WAJIB TOKEN VALID)
    // =========================================================================
    const body = req.method === "GET" ? {} : parseJsonBody(req);
    const token =
      req.method === "GET"
        ? String(req.query?.token || "").trim()
        : String(body?.token || "").trim();

    const authRow = await verifyVgToken(supabase, token);
    if (!authRow) {
      return res.status(401).json({ error: "Sesi videografer tidak valid. Silakan login ulang." });
    }
    const vgId = authRow.telegram_id;

    // 6. VG STANDBY ON/OFF
    if (route === "vg-standby") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const isStandby = Boolean(body?.is_standby);
      const nowIso = new Date().toISOString();
      const { data: updated, error } = await supabase
        .from("videographers")
        .update({
          is_standby: isStandby,
          standby_updated_at: nowIso,
          updated_at: nowIso
        })
        .eq("telegram_id", vgId)
        .select()
        .maybeSingle();

      if (error) return res.status(500).json({ error: "Gagal mengubah status standby.", detail: error.message });
      return res.status(200).json({ ok: true, videographer: updated });
    }

    // 7. MARK RUNNER MET
    if (route === "mark-met") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const telegramId = Number(body?.telegram_id);
      const isMet = Boolean(body?.is_met);
      if (!telegramId || !Number.isFinite(telegramId)) {
        return res.status(400).json({ error: "telegram_id tidak valid." });
      }

      const { data, error } = await supabase
        .from("runners")
        .update({
          is_met: isMet,
          met_at: isMet ? new Date().toISOString() : null
        })
        .eq("telegram_id", telegramId)
        .select()
        .maybeSingle();

      if (error) return res.status(500).json({ error: "Gagal menyimpan status bertemu.", detail: error.message });
      if (!data) return res.status(404).json({ error: "Data pelari sudah tidak ada." });

      const todayWib = getWibDateStr();
      await supabase
        .from("daily_logs")
        .update({ vg_marked_met: isMet, updated_at: new Date().toISOString() })
        .eq("run_date", todayWib)
        .eq("telegram_id", telegramId);

      return res.status(200).json({ ok: true, runner: data });
    }

    // 8. VG SPOTS (CREATE / UPDATE / DELETE)
    if (route === "vg-spots") {
      const action = req.method === "DELETE" ? "delete" : req.method === "PUT" ? "update" : body?.action || "create";

      if (action === "delete") {
        const spotId = Number(body?.spot_id);
        if (!spotId || !Number.isFinite(spotId)) return res.status(400).json({ error: "ID titik stay tidak valid." });
        const { data: deleted, error: delErr } = await supabase
          .from("videographer_spots")
          .delete()
          .eq("id", spotId)
          .eq("telegram_id", vgId)
          .select()
          .maybeSingle();
        if (delErr) return res.status(500).json({ error: "Gagal menghapus titik stay.", detail: delErr.message });
        if (!deleted) return res.status(404).json({ error: "Titik stay tidak ditemukan." });
        return res.status(200).json({ ok: true, deleted_id: deleted.id });
      }

      if (action === "update") {
        const spotId = Number(body?.spot_id);
        if (!spotId || !Number.isFinite(spotId)) return res.status(400).json({ error: "ID titik stay tidak valid." });
        const { data: existingSpot, error: fetchErr } = await supabase
          .from("videographer_spots")
          .select("*")
          .eq("id", spotId)
          .eq("telegram_id", vgId)
          .maybeSingle();
        if (fetchErr || !existingSpot) return res.status(404).json({ error: "Titik stay tidak ditemukan." });

        let lat = body?.lat !== undefined && body?.lat !== null && body?.lat !== "" ? Number(body.lat) : existingSpot.lat;
        let lng = body?.lng !== undefined && body?.lng !== null && body?.lng !== "" ? Number(body.lng) : existingSpot.lng;
        const gmapsInput = typeof body?.gmaps_input === "string" ? body.gmaps_input.trim() : "";
        let autoLabel = "";

        if (gmapsInput) {
          const resolved = await resolveCoordsAndLabel(gmapsInput);
          if (!resolved) return res.status(400).json({ error: "Link Google Maps atau koordinat tidak terbaca." });
          lat = resolved.lat;
          lng = resolved.lng;
          autoLabel = resolved.label || "";
        }

        if (!isValidLatLng(lat, lng)) return res.status(400).json({ error: "Koordinat titik stay tidak valid." });
        const finalLabel = buildSpotLabel(body?.km, body?.place_name, autoLabel, existingSpot.label);

        const { data: updated, error: updErr } = await supabase
          .from("videographer_spots")
          .update({ label: finalLabel, lat, lng })
          .eq("id", spotId)
          .eq("telegram_id", vgId)
          .select()
          .maybeSingle();
        if (updErr) return res.status(500).json({ error: "Gagal memperbarui titik stay.", detail: updErr.message });
        return res.status(200).json({ ok: true, spot: updated });
      }

      // Create
      let lat = body?.lat !== undefined && body?.lat !== null && body?.lat !== "" ? Number(body.lat) : NaN;
      let lng = body?.lng !== undefined && body?.lng !== null && body?.lng !== "" ? Number(body.lng) : NaN;
      const gmapsInput = typeof body?.gmaps_input === "string" ? body.gmaps_input.trim() : "";
      let autoLabel = "";

      if (gmapsInput && !isValidLatLng(lat, lng)) {
        const resolved = await resolveCoordsAndLabel(gmapsInput);
        if (!resolved) return res.status(400).json({ error: "Link Google Maps atau koordinat tidak terbaca." });
        lat = resolved.lat;
        lng = resolved.lng;
        autoLabel = resolved.label || "";
      }

      if (!isValidLatLng(lat, lng)) {
        return res.status(400).json({ error: "Lokasi pin belum dipilih." });
      }

      const { data: existingSpots } = await supabase
        .from("videographer_spots")
        .select("id")
        .eq("telegram_id", vgId);
      const nextNum = (existingSpots?.length || 0) + 1;
      const finalLabel = buildSpotLabel(body?.km, body?.place_name, autoLabel, `Titik Stay #${nextNum}`);

      const { data: inserted, error: insErr } = await supabase
        .from("videographer_spots")
        .insert({ telegram_id: vgId, label: finalLabel, lat, lng })
        .select()
        .maybeSingle();
      if (insErr) return res.status(500).json({ error: "Gagal menyimpan titik stay.", detail: insErr.message });

      await supabase
        .from("videographers")
        .update({ profile_completed: true, updated_at: new Date().toISOString() })
        .eq("telegram_id", vgId);

      return res.status(200).json({ ok: true, spot: inserted });
    }

    // 9. DELETE RUNNER FROM MAP
    if (route === "vg-runners") {
      const telegramId = Number(body?.telegram_id);
      if (!telegramId || !Number.isFinite(telegramId)) {
        return res.status(400).json({ error: "telegram_id pelari tidak valid." });
      }
      await supabase.from("track_points").delete().eq("telegram_id", telegramId);
      const { data: deleted, error } = await supabase
        .from("runners")
        .delete()
        .eq("telegram_id", telegramId)
        .select()
        .maybeSingle();
      if (error) return res.status(500).json({ error: "Gagal menghapus pelari.", detail: error.message });
      return res.status(200).json({ ok: true, deleted_id: deleted?.telegram_id || telegramId });
    }

    // 10. EDIT VG PROFILE / OUTFIT / PHOTO
    if (route === "vg-profile") {
      if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
      const patch = {
        profile_completed: true,
        updated_at: new Date().toISOString()
      };
      if (typeof body?.name === "string" && body.name.trim()) {
        patch.name = body.name.trim().slice(0, 50);
      }
      if (typeof body?.outfit_desc === "string") {
        patch.outfit_desc = body.outfit_desc.trim().slice(0, 300);
      }
      if (typeof body?.photo_data_url === "string" && body.photo_data_url.startsWith("data:image/")) {
        const fileId = await uploadPhotoViaTelegram(vgId, body.photo_data_url);
        if (fileId) patch.outfit_photo_id = fileId;
      }

      const { data: updated, error } = await supabase
        .from("videographers")
        .update(patch)
        .eq("telegram_id", vgId)
        .select()
        .maybeSingle();
      if (error) return res.status(500).json({ error: "Gagal menyimpan profil.", detail: error.message });
      return res.status(200).json({ ok: true, videographer: updated });
    }

    // 11. VG ROUTES GPX / FIT (UPLOAD / TOGGLE / DELETE)
    if (route === "vg-routes") {
      const action = req.method === "DELETE" ? "delete" : body?.action || "upload";

      if (action === "delete") {
        const routeId = Number(body?.route_id);
        if (!routeId || !Number.isFinite(routeId)) return res.status(400).json({ error: "ID rute tidak valid." });
        const { error: delErr } = await supabase.from("event_routes").delete().eq("id", routeId);
        if (delErr) return res.status(500).json({ error: "Gagal menghapus rute.", detail: delErr.message });
        return res.status(200).json({ ok: true, deleted_id: routeId });
      }

      if (action === "toggle") {
        const routeId = Number(body?.route_id);
        const isActive = Boolean(body?.is_active);
        if (!routeId || !Number.isFinite(routeId)) return res.status(400).json({ error: "ID rute tidak valid." });
        const { data: updated, error: updErr } = await supabase
          .from("event_routes")
          .update({ is_active: isActive })
          .eq("id", routeId)
          .select()
          .maybeSingle();
        if (updErr) return res.status(500).json({ error: "Gagal mengubah status rute.", detail: updErr.message });
        return res.status(200).json({ ok: true, route: updated });
      }

      // Upload
      const filename = String(body?.filename || "route.gpx").trim();
      const customName = String(body?.custom_name || "").trim().slice(0, 64);
      const fileBase64 = typeof body?.file_base64 === "string" ? body.file_base64.trim() : "";
      if (!fileBase64) return res.status(400).json({ error: "Pilih file .GPX atau .FIT terlebih dahulu." });

      const cleanB64 = fileBase64.includes(",") ? fileBase64.split(",").pop() : fileBase64;
      const buffer = Buffer.from(cleanB64, "base64");
      if (buffer.length === 0 || buffer.length > 4.2 * 1024 * 1024) {
        return res.status(400).json({
          error: "Ukuran file terlalu besar untuk upload via web (maks 4 MB). Kirim langsung lewat Bot Telegram untuk file lebih besar."
        });
      }

      const parsed = await parseActivityFile(buffer, filename);
      if (!parsed.points || parsed.points.length < 2) {
        return res.status(400).json({ error: "File tidak berisi jalur koordinat GPS." });
      }

      const routeName = customName || parsed.name || "Rute Lari";
      const { data: inserted, error: insErr } = await supabase
        .from("event_routes")
        .insert({
          telegram_id: vgId,
          name: routeName,
          distance_m: parsed.totalDistanceM || 0,
          points: parsed.points,
          km_markers: parsed.kmMarkers || [],
          is_active: true
        })
        .select()
        .maybeSingle();
      if (insErr) return res.status(500).json({ error: "Gagal menyimpan rute.", detail: insErr.message });
      return res.status(200).json({ ok: true, route: inserted });
    }

    // 12. VG COMMUNITY REPORTS (LIST / KICK / DISMISS)
    if (route === "vg-community") {
      const action = req.method === "GET" ? "list" : String(body?.action || "list");

      if (action === "list") {
        const { data: reports, error } = await supabase
          .from("community_reports")
          .select("*")
          .eq("status", "pending")
          .order("created_at", { ascending: false })
          .limit(50);
        if (error) return res.status(500).json({ error: "Gagal memuat laporan komunitas.", detail: error.message });
        return res.status(200).json({ ok: true, reports: reports || [] });
      }

      if (action === "kick") {
        const telegramId = Number(body?.telegram_id);
        const reportId = body?.report_id ? Number(body.report_id) : null;
        if (!telegramId || !Number.isFinite(telegramId)) return res.status(400).json({ error: "ID pelari tidak valid." });

        const [{ data: existingRunner }, { data: existingProfile }] = await Promise.all([
          supabase.from("runners").select("community").eq("telegram_id", telegramId).maybeSingle(),
          supabase.from("runner_profiles").select("community").eq("telegram_id", telegramId).maybeSingle()
        ]);

        const oldComm = existingRunner?.community || existingProfile?.community || "";
        const nowIso = new Date().toISOString();

        await Promise.all([
          supabase.from("runners").update({ community: "" }).eq("telegram_id", telegramId),
          supabase.from("runner_profiles").update({ community: "", updated_at: nowIso }).eq("telegram_id", telegramId),
          supabase
            .from("community_reports")
            .update({ status: "removed", resolved_at: nowIso })
            .eq("reported_telegram_id", telegramId)
            .eq("status", "pending")
        ]);

        if (reportId) {
          await supabase
            .from("community_reports")
            .update({ status: "removed", resolved_at: nowIso })
            .eq("id", reportId);
        }

        if (oldComm) await notifyRunnerCommunityRemoved(telegramId, oldComm);
        return res.status(200).json({ ok: true, telegram_id: telegramId, removed_community: oldComm });
      }

      if (action === "dismiss") {
        const reportId = Number(body?.report_id);
        if (!reportId || !Number.isFinite(reportId)) return res.status(400).json({ error: "ID laporan tidak valid." });
        await supabase
          .from("community_reports")
          .update({ status: "dismissed", resolved_at: new Date().toISOString() })
          .eq("id", reportId);
        return res.status(200).json({ ok: true, dismissed_id: reportId });
      }

      return res.status(400).json({ error: "Aksi tidak dikenal." });
    }

    return res.status(404).json({ error: `Route '${route}' tidak ditemukan.` });
  } catch (err) {
    console.error(`api/app [${route}] error:`, err);
    return res.status(500).json({ error: err?.message || "Terjadi kesalahan server." });
  }
}
