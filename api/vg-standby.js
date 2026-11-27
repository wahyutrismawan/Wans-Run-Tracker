import { createClient } from "@supabase/supabase-js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseSecretKey) {
    return res.status(500).json({
      error: "Konfigurasi SUPABASE_URL / SUPABASE_SECRET_KEY belum lengkap di Vercel."
    });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    const token = typeof body?.token === "string" ? body.token.trim() : "";
    const isStandby = Boolean(body?.is_standby);

    if (!token) {
      return res.status(401).json({ error: "Akses ditolak. Silakan login videografer terlebih dahulu." });
    }

    const supabase = createClient(supabaseUrl, supabaseSecretKey, {
      auth: { persistSession: false }
    });

    const { data: authRow, error: authErr } = await supabase
      .from("videographer_auth")
      .select("telegram_id")
      .eq("access_token", token)
      .maybeSingle();

    if (authErr || !authRow) {
      return res.status(401).json({ error: "Sesi videografer tidak valid. Silakan login ulang." });
    }

    const nowIso = new Date().toISOString();
    const { data: updated, error: updErr } = await supabase
      .from("videographers")
      .update({
        is_standby: isStandby,
        standby_updated_at: nowIso,
        updated_at: nowIso
      })
      .eq("telegram_id", authRow.telegram_id)
      .select()
      .maybeSingle();

    if (updErr) {
      console.error("Update standby error:", updErr);
      return res.status(500).json({ error: "Gagal mengubah status standby.", detail: updErr.message });
    }

    return res.status(200).json({ ok: true, videographer: updated });
  } catch (err) {
    console.error("vg-standby error:", err);
    return res.status(500).json({ error: "Terjadi kesalahan server.", detail: err?.message || String(err) });
  }
}
