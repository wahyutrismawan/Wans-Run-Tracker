import { createClient } from "@supabase/supabase-js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseSecretKey) {
    return res.status(500).json({ error: "Konfigurasi Supabase belum lengkap." });
  }

  const uid = Number(req.query?.uid);
  if (!uid || !Number.isFinite(uid)) {
    return res.status(200).json({ profile: null });
  }

  try {
    const supabase = createClient(supabaseUrl, supabaseSecretKey, {
      auth: { persistSession: false }
    });

    const { data: profile } = await supabase
      .from("runner_profiles")
      .select("telegram_id, name, bib, category, community, gender")
      .eq("telegram_id", uid)
      .maybeSingle();

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ profile: profile || null });
  } catch (err) {
    console.error("viewer api error:", err);
    return res.status(500).json({ error: "Gagal memuat profil." });
  }
}
