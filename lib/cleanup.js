import { createClient } from "@supabase/supabase-js";
import { sendOverlayPngToTelegram, calcActiveElapsedSec, formatSecondsHMS } from "./overlay-gen.js";
import { getSocialLinks, buildTelegramSocialRows } from "./social-settings.js";
import { isGuestRunnerId, preserveRunnerSnapMeta } from "./live-auth.js";

const INACTIVE_TIMEOUT_MS = 60 * 60 * 1000; // 1 jam tidak aktif
const EXPIRY_GRACE_MS = 5 * 60 * 1000; // 5 menit toleransi (cegah auto-stop prematur di iPhone)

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
  if (isGuestRunnerId(runner?.telegram_id)) return endRefMs;
  try {
    const { data: pts } = await supabase
      .from("track_points")
      .select("lat, lng, recorded_at")
      .eq("telegram_id", runner.telegram_id)
      .order("id", { ascending: true })
      .limit(500);

    let effEndMs = endRefMs;
    if (!runner.is_paused && Array.isArray(pts) && pts.length > 0) {
      const lastPtMs = pts[pts.length - 1]?.recorded_at
        ? new Date(pts[pts.length - 1].recorded_at).getTime()
        : 0;
      if (Number.isFinite(lastPtMs) && lastPtMs > 0 && effEndMs - lastPtMs > 25000) {
        effEndMs = lastPtMs;
      }
    }

    const activeSec = calcActiveElapsedSec(runner, effEndMs);
    const totalDistM = Number(runner.total_distance_m || 0);
    const avgPaceSec =
      totalDistM >= 50 && activeSec > 0 ? activeSec / (totalDistM / 1000) : Number(runner.avg_pace_sec || 0);

    const { data: prevProfRow } = await supabase
      .from("runner_profiles")
      .select("last_run_snapshot")
      .eq("telegram_id", runner.telegram_id)
      .maybeSingle();
    const preservedMeta = preserveRunnerSnapMeta(prevProfRow?.last_run_snapshot);

    const snapshot = {
      ...preservedMeta,
      total_distance_m: totalDistM,
      elapsed_sec: activeSec,
      avg_pace_sec: avgPaceSec,
      last_lat: runner.lat,
      last_lng: runner.lng,
      track_points: (pts || []).map((p) => [p.lat, p.lng]),
      session_msg_id: Number(runner.session_msg_id) > 0 ? runner.session_msg_id : null,
      live_expires_at: runner.live_expires_at || null,
      last_live_at: runner.updated_at || new Date().toISOString(),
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
    return effEndMs;
  } catch (err) {
    console.error("saveRunSnapshotBeforeDelete error:", err);
    return endRefMs;
  }
}

async function sendAutoStopNotification(runner, reason = "inactive", customEndMs = null, socialLinks = null) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !runner?.telegram_id || isGuestRunnerId(runner.telegram_id)) return;

  const endRef =
    customEndMs && Number.isFinite(customEndMs)
      ? customEndMs
      : reason === "expired" && runner.live_expires_at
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
      ? "Durasi Live Location kamu di Telegram telah selesai, sehingga hasil lari &amp; overlay PNG langsung kami kirimkan."
      : "Karena tidak ada pembaruan lokasi selama lebih dari <b>1 jam</b>, data tracking kamu di website sudah <b>otomatis dihapus</b> demi privasi.";

  const text = [
    headerTitle,
    "",
    `📏 Jarak tercatat: <b>${km} km</b>`,
    `⏱️ Time: <b>${timeStr}</b>`,
    `⚡ Average Pace: <b>${pace}</b>`,
    "",
    reasonNote,
    "Data overlay masih kurang pas? Tekan <b>📂 Koreksi Overlay (GPX/FIT)</b> untuk unggah file dari Strava/Garmin/Coros!",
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
            [{ text: "📂 Koreksi Overlay (GPX / FIT)", callback_data: "correct_overlay_gpx" }],
            [
              {
                text: "🔍 Search by BIB (Web)",
                url: `${(process.env.APP_BASE_URL || "https://wans-run-tracker.vercel.app").replace(/\/+$/, "")}/?open=bib&uid=${runner.telegram_id}${runner.bib ? `&bib=${encodeURIComponent(runner.bib)}` : ""}`
              }
            ],
            [
              { text: "▶️ Lanjutkan Lari", callback_data: "runner_continue_last" },
              { text: "🔄 Ulang Tracking", callback_data: "runner_restart_fresh" }
            ],
            [
              { text: "✅ Ya, Ketemu Videografer", callback_data: "confirm_met_yes" },
              { text: "❌ Tidak", callback_data: "confirm_met_no" }
            ],
            ...buildTelegramSocialRows(socialLinks || {})
          ]
        }
      })
    });
  } catch (err) {
    console.error("Failed sending auto-stop notification:", err);
  }

  await sendOverlayPngToTelegram(runner.telegram_id, { ...runner, avg_pace_sec: paceVal }, endRef);
}

async function sendVgAutoStopNotification(vg, reason = "inactive", customEndMs = null) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !vg?.telegram_id) return;

  const endRef =
    customEndMs && Number.isFinite(customEndMs)
      ? customEndMs
      : reason === "expired" && vg.live_expires_at
        ? new Date(vg.live_expires_at).getTime()
        : vg.live_updated_at
          ? new Date(vg.live_updated_at).getTime()
          : Date.now();

  const totalDistM = Number(vg.total_distance_m || 0);
  const km = (totalDistM / 1000).toFixed(2);
  const activeSec = calcActiveElapsedSec(vg, endRef);
  const timeStr = formatSecondsHMS(activeSec);
  const distKmNum = totalDistM / 1000;
  const paceVal =
    vg.avg_pace_sec > 0
      ? vg.avg_pace_sec
      : distKmNum >= 0.05 && activeSec > 0
        ? activeSec / distKmNum
        : 0;
  const pace = formatPace(paceVal);

  const text = [
    reason === "expired"
      ? "<b>⏱️ Live Tracking Videografer Selesai (Durasi Habis)</b>"
      : "<b>⏱️ Live Tracking Videografer Dihentikan Otomatis (&gt;1 Jam Tidak Aktif)</b>",
    "",
    `📏 Jarak tercatat: <b>${km} km</b>`,
    `⏱️ Time: <b>${timeStr}</b>`,
    `⚡ Average Pace: <b>${pace}</b>`,
    "",
    "Data overlay masih kurang tepat? Kirim file <b>.GPX / .FIT</b> lewat tombol di bawah untuk mengoreksi overlay PNG kamu."
  ].join("\n");

  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: vg.telegram_id,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: {
          inline_keyboard: [
            [{ text: "📂 Koreksi Overlay (GPX / FIT)", callback_data: "correct_overlay_gpx" }],
            [{ text: "▶️ Lanjutkan Tracking Sebelumnya", callback_data: "vg_continue_last" }],
            [{ text: "🎥 Menu Videografer", callback_data: "menu_videografer" }]
          ]
        }
      })
    });
  } catch (err) {
    console.error("Failed sending VG auto-stop notification:", err);
  }

  await sendOverlayPngToTelegram(
    vg.telegram_id,
    {
      name: vg.name || "VIDEOGRAPHER",
      bib: "",
      community: "",
      total_distance_m: totalDistM,
      started_at: vg.started_at,
      is_paused: vg.is_paused,
      paused_at: vg.paused_at,
      total_paused_sec: vg.total_paused_sec,
      avg_pace_sec: paceVal
    },
    endRef
  );
}

async function cleanupInactiveVideographers(supabase) {
  const nowMs = Date.now();
  const inactiveCutoffIso = new Date(nowMs - INACTIVE_TIMEOUT_MS).toISOString();
  const expiredCutoffIso = new Date(nowMs - EXPIRY_GRACE_MS).toISOString();

  const { data: vgs, error } = await supabase
    .from("videographers")
    .select("*")
    .eq("is_live", true)
    .or(`live_expires_at.lt.${expiredCutoffIso},live_updated_at.lt.${inactiveCutoffIso}`);

  if (error || !Array.isArray(vgs) || vgs.length === 0) return 0;

  let stopped = 0;
  const nowIso = new Date(nowMs).toISOString();

  for (const vg of vgs) {
    if (vg.is_paused) {
      const pausedMs = vg.paused_at ? new Date(vg.paused_at).getTime() : nowMs;
      if (nowMs - pausedMs < 6 * 60 * 60 * 1000) continue;
    }

    const vgLastUpdMs = vg.live_updated_at ? new Date(vg.live_updated_at).getTime() : 0;
    const isSilent5m = vgLastUpdMs > 0 && nowMs - vgLastUpdMs > EXPIRY_GRACE_MS;
    const isDurationExpired =
      Boolean(vg.live_expires_at) &&
      new Date(vg.live_expires_at).getTime() < nowMs - EXPIRY_GRACE_MS &&
      isSilent5m;
    const isInactive1h = vgLastUpdMs > 0 && vgLastUpdMs < nowMs - INACTIVE_TIMEOUT_MS;

    if (!isDurationExpired && !isInactive1h) continue;

    const endRefMs = isDurationExpired
      ? new Date(vg.live_expires_at).getTime()
      : new Date(vg.live_updated_at || nowMs).getTime();

    const { data: pts } = await supabase
      .from("vg_track_points")
      .select("lat, lng, recorded_at")
      .eq("telegram_id", vg.telegram_id)
      .order("id", { ascending: true })
      .limit(500);

    let effEndMs = endRefMs;
    if (!vg.is_paused && Array.isArray(pts) && pts.length > 0) {
      const lastPtMs = pts[pts.length - 1]?.recorded_at
        ? new Date(pts[pts.length - 1].recorded_at).getTime()
        : 0;
      if (Number.isFinite(lastPtMs) && lastPtMs > 0 && effEndMs - lastPtMs > 25000) {
        effEndMs = lastPtMs;
      }
    }

    const activeSec = calcActiveElapsedSec(vg, effEndMs);
    const totalDistM = Number(vg.total_distance_m || 0);
    const avgPaceSec =
      totalDistM >= 50 && activeSec > 0 ? activeSec / (totalDistM / 1000) : Number(vg.avg_pace_sec || 0);

    const prevVgNotifPrefs = vg?.last_run_snapshot?.notif_prefs || null;
    const snapshot = {
      total_distance_m: totalDistM,
      elapsed_sec: activeSec,
      avg_pace_sec: avgPaceSec,
      last_lat: vg.lat,
      last_lng: vg.lng,
      track_points: (pts || []).map((p) => [p.lat, p.lng]),
      session_msg_id: Number(vg.live_msg_id) > 0 ? vg.live_msg_id : null,
      live_expires_at: vg.live_expires_at || null,
      last_live_at: vg.live_updated_at || nowIso,
      ...(prevVgNotifPrefs ? { notif_prefs: prevVgNotifPrefs } : {}),
      saved_at: nowIso,
      run_date: getWibDateStr()
    };

    // Atomic update: pastikan is_live masih true agar anti-notifikasi ganda
    const { data: updatedVg, error: updErr } = await supabase
      .from("videographers")
      .update({
        is_live: false,
        lat: null,
        lng: null,
        live_msg_id: null,
        live_expires_at: null,
        is_paused: false,
        paused_at: null,
        live_updated_at: nowIso,
        last_run_snapshot: snapshot,
        updated_at: nowIso
      })
      .eq("telegram_id", vg.telegram_id)
      .eq("is_live", true)
      .select()
      .maybeSingle();

    if (updErr || !updatedVg) continue;

    stopped += 1;
    await supabase.from("vg_track_points").delete().eq("telegram_id", vg.telegram_id);
    await sendVgAutoStopNotification(vg, isDurationExpired ? "expired" : "inactive", effEndMs);
  }

  return stopped;
}

export async function cleanupInactiveRunners(supabase) {
  const nowMs = Date.now();
  const inactiveCutoffIso = new Date(nowMs - INACTIVE_TIMEOUT_MS).toISOString();
  const expiredCutoffIso = new Date(nowMs - EXPIRY_GRACE_MS).toISOString();

  // Sekaligus bersihkan videografer live yang durasinya habis / >1 jam
  await cleanupInactiveVideographers(supabase).catch((e) =>
    console.error("cleanupInactiveVideographers error:", e)
  );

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
    if (r.is_paused) {
      const pausedMs = r.paused_at ? new Date(r.paused_at).getTime() : nowMs;
      if (nowMs - pausedMs < 6 * 60 * 60 * 1000) continue;
    }

    const rLastUpdMs = r.updated_at ? new Date(r.updated_at).getTime() : 0;
    const isSilent5m = rLastUpdMs > 0 && nowMs - rLastUpdMs > EXPIRY_GRACE_MS;
    const isDurationExpired =
      Boolean(r.live_expires_at) &&
      new Date(r.live_expires_at).getTime() < nowMs - EXPIRY_GRACE_MS &&
      isSilent5m;
    const isInactive1h = rLastUpdMs > 0 && rLastUpdMs < nowMs - INACTIVE_TIMEOUT_MS;

    if (!isDurationExpired && !isInactive1h) continue;

    const endRefMs = isDurationExpired
      ? new Date(r.live_expires_at).getTime()
      : new Date(r.updated_at || nowMs).getTime();

    const effectiveRunnerEndMs = await saveRunSnapshotBeforeDelete(supabase, r, endRefMs);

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
    const socialForAuto = await getSocialLinks(supabase);
    await sendAutoStopNotification(deletedRow, isDurationExpired ? "expired" : "inactive", effectiveRunnerEndMs, socialForAuto);
  }

  return { removed: removedCount, error: null };
}

