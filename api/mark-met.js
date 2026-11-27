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
    const telegramId = Number(body?.telegram_id);
    const isMet = Boolean(body?.is_met);

    if (!telegramId || !Number.isFinite(telegramId)) {
      return res.status(400).json({ error: "telegram_id tidak valid." });
    }

    const supabase = createClient(supabaseUrl, supabaseSecretKey, {
      auth: { persistSession: false }
    });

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
        error: "Data pelari sudah tidak ada (kemungkinan tracking sudah dihentikan)."
      });
    }

    return res.status(200).json({ ok: true, runner: data });
  } catch (err) {
    console.error("mark-met error:", err);
    return res.status(500).json({
      error: "Terjadi kesalahan server.",
      detail: err?.message || String(err)
    });
  }
}
