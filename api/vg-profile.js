import { createClient } from "@supabase/supabase-js";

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

export default async function handler(req, res) {
  if (req.method !== "POST") {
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
      if (fileId) {
        patch.outfit_photo_id = fileId;
      }
    }

    const { data: updated, error } = await supabase
      .from("videographers")
      .update(patch)
      .eq("telegram_id", vgId)
      .select()
      .maybeSingle();

    if (error) {
      console.error("vg-profile update error:", error);
      return res.status(500).json({ error: "Gagal menyimpan profil videografer.", detail: error.message });
    }

    return res.status(200).json({ ok: true, videographer: updated });
  } catch (err) {
    console.error("vg-profile error:", err);
    return res.status(500).json({ error: err?.message || "Terjadi kesalahan server." });
  }
}
