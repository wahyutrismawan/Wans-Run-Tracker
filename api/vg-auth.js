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
    const pin = typeof body?.pin === "string" ? body.pin.trim() : "";
    const token = typeof body?.token === "string" ? body.token.trim() : "";

    if (!pin && !token) {
      return res.status(400).json({ error: "Masukkan PIN 6 digit untuk login." });
    }

    const supabase = createClient(supabaseUrl, supabaseSecretKey, {
      auth: { persistSession: false }
    });

    let authRow = null;

    if (token) {
      const { data, error } = await supabase
        .from("videographer_auth")
        .select("telegram_id, access_token, login_pin")
        .eq("access_token", token)
        .maybeSingle();

      if (error) {
        console.error("vg-auth token query error:", error);
        return res.status(500).json({ error: "Gagal memverifikasi akses videografer.", detail: error.message });
      }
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

      if (error) {
        console.error("vg-auth pin query error:", error);
        return res.status(500).json({ error: "Gagal memeriksa PIN di database.", detail: error.message });
      }
      authRow = data;
    }

    if (!authRow) {
      return res.status(401).json({
        error: token
          ? "Sesi login tidak valid atau kedaluwarsa. Silakan login ulang dengan PIN 6 digit."
          : "PIN 6 digit salah atau belum terdaftar. Daftarkan PIN dulu lewat /start videografer di Bot Telegram."
      });
    }

    const { data: vg } = await supabase
      .from("videographers")
      .select("*")
      .eq("telegram_id", authRow.telegram_id)
      .maybeSingle();

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      ok: true,
      token: authRow.access_token,
      videographer: vg || {
        telegram_id: authRow.telegram_id,
        name: "Videografer",
        is_standby: false
      }
    });
  } catch (err) {
    console.error("vg-auth error:", err);
    return res.status(500).json({ error: "Terjadi kesalahan server.", detail: err?.message || String(err) });
  }
}
