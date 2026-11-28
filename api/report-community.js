import { createClient } from "@supabase/supabase-js";

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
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
    const reportedId = Number(body?.reported_telegram_id);
    const reporterId = body?.reporter_telegram_id ? Number(body.reporter_telegram_id) : null;
    const reason = String(body?.reason || "").trim().slice(0, 200);

    if (!reportedId || !Number.isFinite(reportedId)) {
      return res.status(400).json({ error: "ID pelari yang dilaporkan tidak valid." });
    }

    if (reporterId && reportedId === reporterId) {
      return res.status(400).json({ error: "Kamu tidak bisa melaporkan dirimu sendiri." });
    }

    const supabase = createClient(supabaseUrl, supabaseSecretKey, {
      auth: { persistSession: false }
    });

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

    // Cegah laporan duplikat yang masih pending dari pelapor yang sama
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
      console.error("Insert community_reports error:", insErr);
      return res.status(500).json({ error: "Gagal mengirim laporan.", detail: insErr.message });
    }

    await notifyVideographersTelegram(supabase, inserted);

    return res.status(200).json({
      ok: true,
      report: inserted,
      message: "Laporan terkirim ke videografer untuk segera ditinjau."
    });
  } catch (err) {
    console.error("report-community error:", err);
    return res.status(500).json({ error: "Terjadi kesalahan server.", detail: err?.message || String(err) });
  }
}
