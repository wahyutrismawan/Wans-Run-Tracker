import { createClient } from "@supabase/supabase-js";
import { parseActivityFile } from "./_activity-parser.js";

export default async function handler(req, res) {
  if (req.method !== "POST" && req.method !== "DELETE") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseSecretKey) {
    return res.status(500).json({ error: "Konfigurasi Supabase belum lengkap di Vercel." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const token = typeof body?.token === "string" ? body.token.trim() : "";

    if (!token) {
      return res.status(401).json({ error: "Login videografer diperlukan." });
    }

    const supabase = createClient(supabaseUrl, supabaseSecretKey, {
      auth: { persistSession: false }
    });

    const { data: authRow } = await supabase
      .from("videographer_auth")
      .select("telegram_id")
      .eq("access_token", token)
      .maybeSingle();

    if (!authRow) {
      return res.status(401).json({ error: "Sesi videografer tidak valid. Silakan login ulang." });
    }

    const vgId = authRow.telegram_id;
    const action = req.method === "DELETE" ? "delete" : body?.action || "upload";

    // ==================== HAPUS RUTE ====================
    if (action === "delete") {
      const routeId = Number(body?.route_id);
      if (!routeId || !Number.isFinite(routeId)) {
        return res.status(400).json({ error: "ID rute tidak valid." });
      }

      const { error: delErr } = await supabase
        .from("event_routes")
        .delete()
        .eq("id", routeId);

      if (delErr) {
        return res.status(500).json({ error: "Gagal menghapus rute.", detail: delErr.message });
      }

      return res.status(200).json({ ok: true, deleted_id: routeId });
    }

    // ==================== TOGGLE TAMPIL / SEMBUNYI RUTE ====================
    if (action === "toggle") {
      const routeId = Number(body?.route_id);
      const isActive = Boolean(body?.is_active);
      if (!routeId || !Number.isFinite(routeId)) {
        return res.status(400).json({ error: "ID rute tidak valid." });
      }

      const { data: updated, error: updErr } = await supabase
        .from("event_routes")
        .update({ is_active: isActive })
        .eq("id", routeId)
        .select()
        .maybeSingle();

      if (updErr) {
        return res.status(500).json({ error: "Gagal mengubah status rute.", detail: updErr.message });
      }

      return res.status(200).json({ ok: true, route: updated });
    }

    // ==================== UPLOAD RUTE GPX / FIT ====================
    const filename = String(body?.filename || "route.gpx").trim();
    const customName = String(body?.custom_name || "").trim().slice(0, 64);
    const fileBase64 = typeof body?.file_base64 === "string" ? body.file_base64.trim() : "";

    if (!fileBase64) {
      return res.status(400).json({ error: "Pilih file .GPX atau .FIT terlebih dahulu." });
    }

    const cleanB64 = fileBase64.includes(",") ? fileBase64.split(",").pop() : fileBase64;
    const buffer = Buffer.from(cleanB64, "base64");

    if (buffer.length === 0 || buffer.length > 4.2 * 1024 * 1024) {
      return res.status(400).json({
        error: "Ukuran file terlalu besar untuk upload via web (maks 4 MB). Untuk file lebih besar, kirim langsung lewat Bot Telegram."
      });
    }

    const parsed = await parseActivityFile(buffer, filename);
    if (!parsed.points || parsed.points.length < 2) {
      return res.status(400).json({ error: "File tidak berisi jalur koordinat GPS yang bisa ditampilkan di peta." });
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

    if (insErr) {
      console.error("Insert event_routes error:", insErr);
      return res.status(500).json({ error: "Gagal menyimpan rute ke database.", detail: insErr.message });
    }

    return res.status(200).json({ ok: true, route: inserted });
  } catch (err) {
    console.error("vg-routes error:", err);
    return res.status(400).json({ error: err?.message || "Gagal memproses file rute GPX/FIT." });
  }
}
