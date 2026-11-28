import { createClient } from "@supabase/supabase-js";

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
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
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseSecretKey) {
    return res.status(500).json({ error: "Konfigurasi Supabase belum lengkap di Vercel." });
  }

  try {
    const body = req.method === "POST"
      ? (typeof req.body === "string" ? JSON.parse(req.body) : req.body || {})
      : {};
    const token = req.method === "GET"
      ? String(req.query?.token || "").trim()
      : String(body?.token || "").trim();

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
      return res.status(401).json({ error: "Sesi videografer tidak valid." });
    }

    const action = req.method === "GET" ? "list" : String(body?.action || "list");

    // ==================== LIST PENDING REPORTS ====================
    if (action === "list") {
      const { data: reports, error } = await supabase
        .from("community_reports")
        .select("*")
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .limit(50);

      if (error) {
        return res.status(500).json({ error: "Gagal memuat laporan komunitas.", detail: error.message });
      }

      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ ok: true, reports: reports || [] });
    }

    // ==================== KELUARKAN PELARI DARI KOMUNITAS ====================
    if (action === "kick") {
      const telegramId = Number(body?.telegram_id);
      const reportId = body?.report_id ? Number(body.report_id) : null;

      if (!telegramId || !Number.isFinite(telegramId)) {
        return res.status(400).json({ error: "ID pelari tidak valid." });
      }

      const { data: existingRunner } = await supabase
        .from("runners")
        .select("community")
        .eq("telegram_id", telegramId)
        .maybeSingle();

      const { data: existingProfile } = await supabase
        .from("runner_profiles")
        .select("community")
        .eq("telegram_id", telegramId)
        .maybeSingle();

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

      if (oldComm) {
        await notifyRunnerCommunityRemoved(telegramId, oldComm);
      }

      return res.status(200).json({ ok: true, telegram_id: telegramId, removed_community: oldComm });
    }

    // ==================== ABAIKAN LAPORAN ====================
    if (action === "dismiss") {
      const reportId = Number(body?.report_id);
      if (!reportId || !Number.isFinite(reportId)) {
        return res.status(400).json({ error: "ID laporan tidak valid." });
      }

      await supabase
        .from("community_reports")
        .update({ status: "dismissed", resolved_at: new Date().toISOString() })
        .eq("id", reportId);

      return res.status(200).json({ ok: true, dismissed_id: reportId });
    }

    return res.status(400).json({ error: "Aksi tidak dikenal." });
  } catch (err) {
    console.error("vg-community error:", err);
    return res.status(500).json({ error: "Terjadi kesalahan server.", detail: err?.message || String(err) });
  }
}
