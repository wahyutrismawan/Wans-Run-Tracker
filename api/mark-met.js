import { createClient } from "@supabase/supabase-js";

function getWibDateStr() {
  const now = new Date();
  const wib = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  return wib.toISOString().slice(0, 10);
}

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
    const telegramId = Number(body?.telegram_id);
    const isMet = Boolean(body?.is_met);
    const token = typeof body?.token === "string" ? body.token.trim() : "";

    if (!telegramId || !Number.isFinite(telegramId)) {
      return res.status(400).json({ error: "telegram_id tidak valid." });
    }

    const supabase = createClient(supabaseUrl, supabaseSecretKey, {
      auth: { persistSession: false }
    });

    if (!token) {
      return res.status(401).json({ error: "Login videografer diperlukan untuk menandai pelari." });
    }

    const { data: authRow } = await supabase
      .from("videographer_auth")
      .select("telegram_id")
      .eq("access_token", token)
      .maybeSingle();

    if (!authRow) {
      return res.status(401).json({ error: "Sesi videografer tidak valid. Silakan login ulang." });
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

    if (error) {
      console.error("Update is_met error:", error);
      return res.status(500).json({
        error: "Gagal menyimpan status bertemu ke database.",
        detail: error.message
      });
    }

    if (!data) {
      return res.status(404).json({
        error: "Data pelari sudah tidak ada (tracking sudah dihentikan)."
      });
    }

    const todayWib = getWibDateStr();
    await supabase
      .from("daily_logs")
      .update({
        vg_marked_met: isMet,
        updated_at: new Date().toISOString()
      })
      .eq("run_date", todayWib)
      .eq("telegram_id", telegramId);

    return res.status(200).json({ ok: true, runner: data });
  } catch (err) {
    console.error("mark-met error:", err);
    return res.status(500).json({
      error: "Terjadi kesalahan server.",
      detail: err?.message || String(err)
    });
  }
}
