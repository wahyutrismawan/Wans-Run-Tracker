import { createClient } from "@supabase/supabase-js";
import { sendOverlayPngToTelegram, formatMovingTime } from "./_overlay-gen.js";

const INACTIVE_TIMEOUT_MS = 60 * 60 * 1000; // 1 jam

function formatPace(secPerKm) {
  if (!secPerKm || !Number.isFinite(secPerKm) || secPerKm <= 0 || secPerKm > 3600) {
    return "--:-- /km";
  }
  const mins = Math.floor(secPerKm / 60);
  const secs = Math.round(secPerKm % 60);
  if (secs === 60) return `${mins + 1}:00 /km`;
  return `${mins}:${String(secs).padStart(2, "0")} /km`;
}

function getWibDateStr() {
  const now = new Date();
  const wib = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  return wib.toISOString().slice(0, 10);
}

async function sendAutoStopNotification(runner) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !runner?.telegram_id) return;

  const km = ((Number(runner.total_distance_m) || 0) / 1000).toFixed(2);
  const pace = formatPace(runner.avg_pace_sec);
  const endRef = runner.updated_at || Date.now();
  const movingTime = formatMovingTime(runner.started_at, endRef);

  const text = [
    "<b>⏱️ Tracking Dihentikan Otomatis (Tidak Aktif > 1 Jam)</b>",
    "",
    `📏 Jarak tercatat: <b>${km} km</b>`,
    `⏱️ Moving Time: <b>${movingTime}</b>`,
    `⚡ Average Pace: <b>${pace}</b>`,
    "",
    "Karena tidak ada pembaruan lokasi selama lebih dari <b>1 jam</b>, data tracking kamu di website sudah <b>otomatis dihapus</b> demi privasi.",
    "🔒 <i>Jika pesan Live Location di Telegram masih berjalan, jangan lupa tekan <b>Stop Sharing</b> juga ya.</i>",
    "",
    "━━━━━━━━━━━━━━━━━━━━",
    "<b>🎥 Apakah kamu tadi sempat bertemu dengan videografer di rute?</b>",
    "<i>Jika pilih <b>Ya</b>, link preview Google Foto akan otomatis dikirim ke chat ini.</i>"
  ].join("\n");

  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: runner.telegram_id,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Ya, Ketemu Videografer", callback_data: "confirm_met_yes" },
              { text: "❌ Tidak", callback_data: "confirm_met_no" }
            ],
            [{ text: "📷 Instagram @wans_visual", url: "https://instagram.com/wans_visual" }]
          ]
        }
      })
    });
  } catch (err) {
    console.error("Failed sending auto-stop notification:", err);
  }

  // Kirim juga overlay PNG transparan hasil lari
  await sendOverlayPngToTelegram(runner.telegram_id, runner, endRef);
}

export async function cleanupInactiveRunners(supabase) {
  const cutoffIso = new Date(Date.now() - INACTIVE_TIMEOUT_MS).toISOString();

  const { data: expiredRunners, error } = await supabase
    .from("runners")
    .delete()
    .lt("updated_at", cutoffIso)
    .select();

  if (error) {
    console.error("cleanupInactiveRunners error:", error);
    return { removed: 0, error };
  }

  if (!Array.isArray(expiredRunners) || expiredRunners.length === 0) {
    return { removed: 0, error: null };
  }

  const todayWib = getWibDateStr();
  const nowIso = new Date().toISOString();

  for (const r of expiredRunners) {
    try {
      await supabase.from("daily_logs").upsert(
        {
          run_date: todayWib,
          telegram_id: r.telegram_id,
          chat_id: r.telegram_id,
          name: r.name || "",
          bib: r.bib || "",
          community: r.community || "",
          has_tracked: true,
          vg_marked_met: Boolean(r.is_met),
          updated_at: nowIso
        },
        { onConflict: "run_date,telegram_id" }
      );
    } catch (e) {
      console.error("daily_logs sync on auto-stop error:", e);
    }

    await supabase.from("track_points").delete().eq("telegram_id", r.telegram_id);
    await sendAutoStopNotification(r);
  }

  return { removed: expiredRunners.length, error: null };
}

export default async function handler(req, res) {
  if (req.method !== "POST" && req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseSecretKey) {
    return res.status(500).json({ error: "Konfigurasi Supabase belum lengkap." });
  }

  const supabase = createClient(supabaseUrl, supabaseSecretKey, {
    auth: { persistSession: false }
  });

  const result = await cleanupInactiveRunners(supabase);
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({
    ok: !result.error,
    removed: result.removed
  });
}
