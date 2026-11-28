import { createClient } from "@supabase/supabase-js";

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
    const telegramId = Number(body?.telegram_id);

    if (!token) {
      return res.status(401).json({ error: "Login videografer diperlukan." });
    }

    if (!telegramId || !Number.isFinite(telegramId)) {
      return res.status(400).json({ error: "telegram_id pelari tidak valid." });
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

    await supabase.from("track_points").delete().eq("telegram_id", telegramId);
    const { data: deleted, error } = await supabase
      .from("runners")
      .delete()
      .eq("telegram_id", telegramId)
      .select()
      .maybeSingle();

    if (error) {
      console.error("Delete runner error:", error);
      return res.status(500).json({ error: "Gagal menghapus pelari dari peta.", detail: error.message });
    }

    return res.status(200).json({ ok: true, deleted_id: deleted?.telegram_id || telegramId });
  } catch (err) {
    console.error("vg-runners error:", err);
    return res.status(500).json({ error: "Terjadi kesalahan server.", detail: err?.message || String(err) });
  }
}
