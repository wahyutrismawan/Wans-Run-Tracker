import { createClient } from "@supabase/supabase-js";
import { sendOverlayPngToTelegram, calcActiveElapsedSec, formatSecondsHMS } from "./_overlay-gen.js";

const INACTIVE_TIMEOUT_MS = 60 * 60 * 1000; // 1 jam tidak aktif
const EXPIRY_GRACE_MS = 20 * 1000; // 20 detik toleransi setelah durasi Live Location habis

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

async function saveRunSnapshotBeforeDelete(supabase, runner, endRefMs) {
  try {
    const { data: pts } = await supabase
      .from("track_points")
      .select("lat, lng")
      .eq("telegram_id", runner.telegram_id)
      .order("id", { ascending: true })
      .limit(500);

    const activeSec = calcActiveElapsedSec(runner, endRefMs);
    const totalDistM = Number(runner.total_distance_m || 0);
    const avgPaceSec =
      totalDistM >= 50 && activeSec > 0 ? activeSec / (totalDistM / 1000) : Number(runner.avg_pace_sec || 0);

    const snapshot = {
      total_distance_m: totalDistM,
      elapsed_sec: activeSec,
      avg_pace_sec: avgPaceSec,
      last_lat: runner.lat,
      last_lng: runner.lng,
      track_points: (pts || []).map((p) => [p.lat, p.lng]),
      saved_at: new Date().toISOString(),
      run_date: getWibDateStr()
    };

    await supabase.from("runner_profiles").upsert(
      {
        telegram_id: runner.telegram_id,
        name: runner.name || "Runner",
        bib: runner.bib || "",
        category: runner.category || "",
        community: runner.community || "",
        gender: runner.gender || "",
        outfit_desc: runner.outfit_desc || "",
        outfit_photo_id: runner.outfit_photo_id || "",
        profile_completed: true,
        last_run_snapshot: snapshot,
        updated_at: new Date().toISOString()
      },
      { onConflict: "telegram_id" }
    );
  } catch (err) {
    console.error("saveRunSnapshotBeforeDelete error:", err);
  }
}

async function sendAutoStopNotification(runner, reason = "inactive") {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !runner?.telegram_id) return;

  const endRef =
    reason === "expired" && runner.live_expires_at
      ? new Date(runner.live_expires_at).getTime()
      : runner.updated_at
        ? new Date(runner.updated_at).getTime()
        : Date.now();

  const km = ((Number(runner.total_distance_m) || 0) / 1000).toFixed(2);
  const activeSec = calcActiveElapsedSec(runner, endRef);
  const timeStr = formatSecondsHMS(activeSec);
  const distKmNum = (Number(runner.total_distance_m) || 0) / 1000;
  const paceVal =
    runner.avg_pace_sec > 0
      ? runner.avg_pace_sec
      : distKmNum >= 0.05 && activeSec > 0
        ? activeSec / distKmNum
        : 0;
  const pace = formatPace(paceVal);

  const headerTitle =
    reason === "expired"
      ? "<b>⏱️ Durasi Live Location Habis — Tracking Selesai</b>"
      : "<b>⏱️ Tracking Dihentikan Otomatis (Tidak Aktif > 1 Jam)</b>";

  const reasonNote =
    reason === "expired"
      ? "Durasi Live Location kamu di Telegram telah selesai, sehingga hasil lari & overlay PNG langsung kami kirimkan."
      : "Karena tidak ada pembaruan lokasi selama lebih dari <b>1 jam</b>, data tracking kamu di website sudah <b>otomatis dihapus</b> demi privasi.";

  const text = [
    headerTitle,
    "",
    `📏 Jarak tercatat: <b>${km} km</b>`,
    `⏱️ Time: <b>${timeStr}</b>`,
    `⚡ Average Pace: <b>${pace}</b>`,
    "",
    reasonNote,
    "Kalau masih mau lanjut lari, tekan tombol <b>▶️ Lanjutkan Lari Sebelumnya</b> di bawah agar jarak & waktu otomatis tersambung!",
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
            [{ text: "▶️ Lanjutkan Lari Sebelumnya", callback_data: "runner_continue_last" }],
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

  await sendOverlayPngToTelegram(runner.telegram_id, runner, endRef);
}

export async function cleanupInactiveRunners(supabase) {
  const nowMs = Date.now();
  const inactiveCutoffIso = new Date(nowMs - INACTIVE_TIMEOUT_MS).toISOString();
  const expiredCutoffIso = new Date(nowMs - EXPIRY_GRACE_MS).toISOString();

  // Cari pelari yang benar-benar sudah live tracking (lat tidak null) & tidak sedang di-pause
  // yang durasi Live Location-nya sudah habis ATAU tidak ada update > 1 jam
  const { data: candidates, error: selErr } = await supabase
    .from("runners")
    .select("*")
    .not("lat", "is", null)
    .or(`live_expires_at.lt.${expiredCutoffIso},updated_at.lt.${inactiveCutoffIso}`);

  if (selErr) {
    console.error("cleanupInactiveRunners select error:", selErr);
    return { removed: 0, error: selErr };
  }

  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { removed: 0, error: null };
  }

  const todayWib = getWibDateStr();
  const nowIso = new Date(nowMs).toISOString();
  let removedCount = 0;

  for (const r of candidates) {
    // Jangan hentikan otomatis jika pelari sedang menekan Pause (kecuali > 6 jam)
    if (r.is_paused) {
      const pausedMs = r.paused_at ? new Date(r.paused_at).getTime() : nowMs;
      if (nowMs - pausedMs < 6 * 60 * 60 * 1000) continue;
    }

    const isDurationExpired =
      Boolean(r.live_expires_at) && new Date(r.live_expires_at).getTime() < nowMs - EXPIRY_GRACE_MS;
    const isInactive1h =
      Boolean(r.updated_at) && new Date(r.updated_at).getTime() < nowMs - INACTIVE_TIMEOUT_MS;

    if (!isDurationExpired && !isInactive1h) continue;

    // Simpan snapshot dulu sebelum delete (untuk tombol Lanjutkan Lari)
    const endRefMs = isDurationExpired
      ? new Date(r.live_expires_at).getTime()
      : new Date(r.updated_at || nowMs).getTime();

    await saveRunSnapshotBeforeDelete(supabase, r, endRefMs);

    // Atomic delete dengan mencocokkan updated_at agar tidak mengirim notifikasi ganda
    const { data: deletedRow, error: delErr } = await supabase
      .from("runners")
      .delete()
      .eq("telegram_id", r.telegram_id)
      .eq("updated_at", r.updated_at)
      .select()
      .maybeSingle();

    if (delErr || !deletedRow) continue;

    removedCount += 1;

    try {
      await supabase.from("daily_logs").upsert(
        {
          run_date: todayWib,
          telegram_id: deletedRow.telegram_id,
          chat_id: deletedRow.telegram_id,
          name: deletedRow.name || "",
          bib: deletedRow.bib || "",
          community: deletedRow.community || "",
          has_tracked: true,
          vg_marked_met: Boolean(deletedRow.is_met),
          updated_at: nowIso
        },
        { onConflict: "run_date,telegram_id" }
      );
    } catch (e) {
      console.error("daily_logs sync on auto-stop error:", e);
    }

    await supabase.from("track_points").delete().eq("telegram_id", deletedRow.telegram_id);
    await sendAutoStopNotification(deletedRow, isDurationExpired ? "expired" : "inactive");
  }

  return { removed: removedCount, error: null };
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
