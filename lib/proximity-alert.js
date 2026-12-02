import { haversineMeters } from "./road-snap.js";
import { makeRunnerToken, isGuestRunnerId } from "./live-auth.js";

const DEFAULT_RADIUS_M = 300;
const COOLDOWN_MS = 5 * 60 * 1000; // 5 menit jeda per pasangan pelari-titik agar tidak spam
const LIVE_START_COOLDOWN_MS = 2 * 60 * 1000; // 2 menit jeda notif mulai live per pelari
const HYSTERESIS_M = 130; // Harus menjauh radius + 130m sebelum siap bunyi lagi

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function isVgActiveForSpotAlert(vg, nowMs) {
  if (!vg) return true;
  if (vg.is_standby) return true;
  if (vg.is_live && vg.lat != null && vg.lng != null) return true;
  const times = [vg.updated_at, vg.standby_updated_at, vg.live_updated_at]
    .map((t) => (t ? new Date(t).getTime() : 0))
    .filter((n) => Number.isFinite(n) && n > 0);
  const lastMs = times.length > 0 ? Math.max(...times) : 0;
  return lastMs > 0 && nowMs - lastMs <= 10 * 60 * 1000;
}

function isVgLiveFresh(vg, nowMs) {
  if (!vg || !vg.is_live || vg.lat == null || vg.lng == null) return false;
  const lastMs = vg.live_updated_at
    ? new Date(vg.live_updated_at).getTime()
    : vg.updated_at
      ? new Date(vg.updated_at).getTime()
      : 0;
  return !lastMs || nowMs - lastMs <= 45 * 60 * 1000;
}

async function sendTelegramTextOnly(chatId, text, replyMarkup = null) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !chatId) return false;

  try {
    const payload = {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true
    };
    if (replyMarkup) payload.reply_markup = replyMarkup;

    const resp = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const json = await resp.json().catch(() => null);
    return Boolean(json?.ok);
  } catch (err) {
    console.error("sendTelegramTextOnly error:", err?.message || err);
    return false;
  }
}

async function getVgAccessTokenMap(supabase, vgIds) {
  const map = new Map();
  if (!Array.isArray(vgIds) || vgIds.length === 0) return map;
  try {
    const { data } = await supabase
      .from("videographer_auth")
      .select("telegram_id, access_token")
      .in("telegram_id", vgIds);
    for (const row of data || []) {
      if (row?.telegram_id && row?.access_token) {
        map.set(String(row.telegram_id), row.access_token);
      }
    }
  } catch {
    // ignore
  }
  return map;
}

// ============================================================================
// A. NOTIFIKASI TEKS UNTUK RUNNER (SAAT DEKAT VIDEOGRAFER)
// ============================================================================
async function sendRunnerNearVgTelegram(runnerId, target, distM, baseUrl) {
  const cleanBase = String(baseUrl || process.env.APP_URL || "https://wans-run-tracker.vercel.app").replace(/\/+$/, "");
  const rt = makeRunnerToken(runnerId);
  const webUrl = `${cleanBase}/?mode=runner&uid=${runnerId}&rt=${encodeURIComponent(rt)}&open=vg`;

  const distLabel = `${Math.max(5, Math.round(distM))} m`;
  const vgName = target.vgName || "Videografer @wans_visual";
  const vgOutfit = target.vgOutfit || "";

  const lines = [
    `🎥 <b>Videografer Sudah Dekat! (~${distLabel})</b>`,
    "",
    `📍 <b>Posisi:</b> ${escapeHtml(target.label)}`,
    `🎥 <b>Videografer:</b> ${escapeHtml(vgName)}`,
    ...(vgOutfit ? [`👕 <b>Ciri Outfit:</b> ${escapeHtml(vgOutfit)}`] : []),
    "",
    "✨ <i>Siap-siap pasang gaya terbaikmu saat melintas!</i>"
  ];

  const replyMarkup = {
    inline_keyboard: [
      [{ text: "🌐 Lihat Posisi Videografer di Peta", url: webUrl }],
      [{ text: "🔕 Matikan Notif Dekat Videografer", callback_data: "runner_notif_off" }]
    ]
  };

  // Khusus keterangan teks saja (tanpa foto/media)
  return sendTelegramTextOnly(runnerId, lines.join("\n"), replyMarkup);
}

function buildActiveVgTargets(vgs, spots, nowMs) {
  const vgMap = new Map();
  const targets = [];

  for (const vg of vgs || []) {
    vgMap.set(String(vg.telegram_id), vg);
    if (isVgLiveFresh(vg, nowMs)) {
      targets.push({
        key: `vg_live_${vg.telegram_id}`,
        vgId: Number(vg.telegram_id),
        lat: Number(vg.lat),
        lng: Number(vg.lng),
        label: `Live Tracking · ${vg.name || "Videografer"}`,
        vgName: vg.name || "Videografer",
        vgOutfit: vg.outfit_desc || ""
      });
    }
  }

  for (const sp of spots || []) {
    if (sp?.lat == null || sp?.lng == null) continue;
    const vg = vgMap.get(String(sp.telegram_id));
    if (!isVgActiveForSpotAlert(vg, nowMs)) continue;
    targets.push({
      key: `spot_${sp.id}`,
      vgId: Number(sp.telegram_id),
      lat: Number(sp.lat),
      lng: Number(sp.lng),
      label: sp.label || "Titik Stay Videografer",
      vgName: vg?.name || "Videografer",
      vgOutfit: vg?.outfit_desc || ""
    });
  }

  return targets;
}

export async function checkAndNotifyRunnerNearVideographer(
  supabase,
  runnerObj,
  runnerLat,
  runnerLng,
  baseUrl,
  preloaded = null
) {
  if (!supabase || !runnerObj?.telegram_id) return false;
  if (isGuestRunnerId(runnerObj.telegram_id)) return false;
  if (runnerObj.is_paused || runnerObj.is_active === false) return false;
  if (!Number.isFinite(Number(runnerLat)) || !Number.isFinite(Number(runnerLng))) return false;

  const runnerId = Number(runnerObj.telegram_id);
  const nowMs = Date.now();

  let profile = preloaded?.profile || null;
  let targets = preloaded?.targets || null;

  if (!profile || !targets) {
    const tasks = [
      profile
        ? Promise.resolve({ data: profile })
        : supabase
            .from("runner_profiles")
            .select("telegram_id, name, last_run_snapshot")
            .eq("telegram_id", runnerId)
            .maybeSingle()
    ];

    if (!targets) {
      tasks.push(
        supabase
          .from("videographers")
          .select("telegram_id, name, is_live, is_standby, lat, lng, outfit_desc, updated_at, standby_updated_at, live_updated_at"),
        supabase.from("videographer_spots").select("id, telegram_id, label, lat, lng")
      );
    }

    const results = await Promise.all(tasks);
    profile = results[0]?.data || null;
    if (!targets) {
      targets = buildActiveVgTargets(results[1]?.data || [], results[2]?.data || [], nowMs);
    }
  }

  if (!targets || targets.length === 0) return false;

  const snap =
    profile?.last_run_snapshot && typeof profile.last_run_snapshot === "object"
      ? { ...profile.last_run_snapshot }
      : {};

  const prefs = snap.notif_prefs && typeof snap.notif_prefs === "object" ? snap.notif_prefs : {};
  if (prefs.enabled === false) {
    return false;
  }

  const radiusM = Math.max(100, Math.min(1000, Number(prefs.radiusM || DEFAULT_RADIUS_M)));
  const alertsMap =
    snap.vg_near_alerts && typeof snap.vg_near_alerts === "object" ? { ...snap.vg_near_alerts } : {};

  let stateChanged = false;
  let closestTrigger = null;

  for (const t of targets) {
    if (String(t.vgId) === String(runnerId)) continue;
    const distM = haversineMeters(Number(runnerLat), Number(runnerLng), t.lat, t.lng);
    if (!Number.isFinite(distM)) continue;

    const prev =
      alertsMap[t.key] && typeof alertsMap[t.key] === "object"
        ? { ...alertsMap[t.key] }
        : { ts: 0, armed: true };

    if (distM > radiusM + HYSTERESIS_M) {
      if (prev.armed === false) {
        alertsMap[t.key] = { ...prev, armed: true };
        stateChanged = true;
      }
      continue;
    }

    const cooldownPassed = nowMs - Number(prev.ts || 0) >= COOLDOWN_MS;
    if (distM <= radiusM && prev.armed !== false && cooldownPassed) {
      if (!closestTrigger || distM < closestTrigger.distM) {
        closestTrigger = { target: t, distM };
      }
    }
  }

  if (closestTrigger) {
    alertsMap[closestTrigger.target.key] = { ts: nowMs, armed: false };
    stateChanged = true;
  }

  for (const [k, v] of Object.entries(alertsMap)) {
    if (v?.ts && nowMs - Number(v.ts) > 24 * 3600 * 1000 && v.armed !== false) {
      delete alertsMap[k];
      stateChanged = true;
    }
  }

  if (stateChanged) {
    const nextSnap = { ...snap, vg_near_alerts: alertsMap };
    if (profile) {
      await supabase
        .from("runner_profiles")
        .update({ last_run_snapshot: nextSnap })
        .eq("telegram_id", runnerId);
    } else {
      await supabase.from("runner_profiles").upsert(
        {
          telegram_id: runnerId,
          name: runnerObj.name || "Runner",
          bib: runnerObj.bib || "",
          category: runnerObj.category || "",
          community: runnerObj.community || "",
          gender: runnerObj.gender || "",
          outfit_desc: runnerObj.outfit_desc || "",
          outfit_photo_id: runnerObj.outfit_photo_id || "",
          profile_completed: true,
          last_run_snapshot: nextSnap,
          updated_at: new Date(nowMs).toISOString()
        },
        { onConflict: "telegram_id" }
      );
    }
  }

  if (closestTrigger) {
    return sendRunnerNearVgTelegram(runnerId, closestTrigger.target, closestTrigger.distM, baseUrl);
  }

  return false;
}

// ============================================================================
// B. NOTIFIKASI TEKS UNTUK VIDEOGRAFER (PELARI BARU LIVE LOC & PELARI DEKAT)
// ============================================================================
function buildRunnerTextInfoLines(runnerObj) {
  const bibTag = runnerObj?.bib ? ` (#${escapeHtml(runnerObj.bib)})` : "";
  const guestTag = isGuestRunnerId(runnerObj?.telegram_id) ? " · 🌐 Tamu Web" : "";
  const lines = [`🏃 <b>Pelari:</b> ${escapeHtml(runnerObj?.name || "Runner")}${bibTag}${guestTag}`];
  const meta = [];
  if (runnerObj?.category) meta.push(escapeHtml(runnerObj.category));
  if (runnerObj?.gender) meta.push(escapeHtml(runnerObj.gender));
  if (runnerObj?.community) meta.push(`🤝 ${escapeHtml(runnerObj.community)}`);
  if (meta.length > 0) {
    lines.push(`🏷️ <b>Info:</b> ${meta.join(" · ")}`);
  }
  if (runnerObj?.outfit_desc) {
    lines.push(`👕 <b>Ciri Outfit:</b> ${escapeHtml(runnerObj.outfit_desc)}`);
  }
  return lines;
}

export async function notifyVideographersRunnerStartedLive(supabase, runnerObj, baseUrl) {
  if (!supabase || !runnerObj?.telegram_id) return 0;

  const runnerId = String(runnerObj.telegram_id);
  const nowMs = Date.now();
  const cleanBase = String(baseUrl || process.env.APP_URL || "https://wans-run-tracker.vercel.app").replace(/\/+$/, "");

  const { data: vgs } = await supabase
    .from("videographers")
    .select("telegram_id, name, is_standby, is_live, last_run_snapshot")
    .limit(20);

  if (!Array.isArray(vgs) || vgs.length === 0) return 0;

  const eligibleVgs = vgs.filter((vg) => {
    if (!vg?.telegram_id) return false;
    if (String(vg.telegram_id) === runnerId) return false;
    const prefs = vg.last_run_snapshot?.notif_prefs;
    if (prefs && prefs.enabled === false) return false;
    return true;
  });

  if (eligibleVgs.length === 0) return 0;

  const tokenMap = await getVgAccessTokenMap(
    supabase,
    eligibleVgs.map((v) => v.telegram_id)
  );

  const infoLines = buildRunnerTextInfoLines(runnerObj);
  const textBody = [
    "📡 <b>Pelari Baru Membagikan Live Location!</b>",
    "",
    ...infoLines
  ].join("\n");

  let sentCount = 0;

  for (const vg of eligibleVgs) {
    const snap =
      vg.last_run_snapshot && typeof vg.last_run_snapshot === "object"
        ? { ...vg.last_run_snapshot }
        : {};
    const liveAlerts =
      snap.vg_live_alerts && typeof snap.vg_live_alerts === "object" ? { ...snap.vg_live_alerts } : {};
    const lastSentMs = Number(liveAlerts[runnerId] || 0);
    if (nowMs - lastSentMs < LIVE_START_COOLDOWN_MS) continue;

    liveAlerts[runnerId] = nowMs;
    for (const [k, ts] of Object.entries(liveAlerts)) {
      if (nowMs - Number(ts || 0) > 24 * 3600 * 1000) delete liveAlerts[k];
    }

    await supabase
      .from("videographers")
      .update({ last_run_snapshot: { ...snap, vg_live_alerts: liveAlerts } })
      .eq("telegram_id", vg.telegram_id);

    const vgToken = tokenMap.get(String(vg.telegram_id));
    const webUrl = vgToken
      ? `${cleanBase}/?mode=vg&token=${encodeURIComponent(vgToken)}`
      : `${cleanBase}/?mode=vg`;

    const kb = [
      [{ text: "🌐 Buka Web Videografer", url: webUrl }],
      [{ text: "🔕 Matikan Notif Telegram", callback_data: "vg_notif_off" }]
    ];

    const ok = await sendTelegramTextOnly(vg.telegram_id, textBody, { inline_keyboard: kb });
    if (ok) sentCount += 1;
  }

  return sentCount;
}

export async function checkAndNotifyVideographersRunnerNear(
  supabase,
  runnerObj,
  runnerLat,
  runnerLng,
  baseUrl,
  preloaded = null
) {
  if (!supabase || !runnerObj?.telegram_id) return 0;
  if (runnerObj.is_paused || runnerObj.is_active === false || runnerObj.is_met) return 0;
  if (!Number.isFinite(Number(runnerLat)) || !Number.isFinite(Number(runnerLng))) return 0;

  const runnerId = String(runnerObj.telegram_id);
  const nowMs = Date.now();
  const cleanBase = String(baseUrl || process.env.APP_URL || "https://wans-run-tracker.vercel.app").replace(/\/+$/, "");

  let vgs = preloaded?.vgs || null;
  let spots = preloaded?.spots || null;

  if (!vgs || !spots) {
    const [vgRes, spotRes] = await Promise.all([
      vgs
        ? Promise.resolve({ data: vgs })
        : supabase
            .from("videographers")
            .select("telegram_id, name, is_live, is_standby, lat, lng, live_updated_at, updated_at, last_run_snapshot")
            .limit(20),
      spots
        ? Promise.resolve({ data: spots })
        : supabase.from("videographer_spots").select("id, telegram_id, label, lat, lng").limit(50)
    ]);
    vgs = vgRes?.data || [];
    spots = spotRes?.data || [];
  }

  if (!Array.isArray(vgs) || vgs.length === 0) return 0;

  const spotsByVg = new Map();
  for (const sp of spots || []) {
    if (sp?.lat == null || sp?.lng == null) continue;
    const key = String(sp.telegram_id);
    if (!spotsByVg.has(key)) spotsByVg.set(key, []);
    spotsByVg.get(key).push(sp);
  }

  const tokenMap = await getVgAccessTokenMap(
    supabase,
    vgs.map((v) => v.telegram_id)
  );

  let sentCount = 0;

  for (const vg of vgs) {
    if (!vg?.telegram_id || String(vg.telegram_id) === runnerId) continue;

    const snap =
      vg.last_run_snapshot && typeof vg.last_run_snapshot === "object"
        ? { ...vg.last_run_snapshot }
        : {};
    const prefs = snap.notif_prefs && typeof snap.notif_prefs === "object" ? snap.notif_prefs : {};
    if (prefs.enabled === false) continue;

    const radiusM = Math.max(100, Math.min(1000, Number(prefs.radiusM || DEFAULT_RADIUS_M)));
    const alertsMap =
      snap.runner_near_alerts && typeof snap.runner_near_alerts === "object"
        ? { ...snap.runner_near_alerts }
        : {};

    const vgTargets = [];
    if (isVgLiveFresh(vg, nowMs)) {
      vgTargets.push({
        key: "live",
        lat: Number(vg.lat),
        lng: Number(vg.lng),
        label: "Posisi Live Kamu"
      });
    }
    for (const sp of spotsByVg.get(String(vg.telegram_id)) || []) {
      vgTargets.push({
        key: `spot_${sp.id}`,
        lat: Number(sp.lat),
        lng: Number(sp.lng),
        label: sp.label || "Titik Stay"
      });
    }

    if (vgTargets.length === 0) continue;

    let stateChanged = false;
    let closestTrigger = null;

    for (const t of vgTargets) {
      const distM = haversineMeters(Number(runnerLat), Number(runnerLng), t.lat, t.lng);
      if (!Number.isFinite(distM)) continue;

      const alertKey = `${runnerId}:${t.key}`;
      const prev =
        alertsMap[alertKey] && typeof alertsMap[alertKey] === "object"
          ? { ...alertsMap[alertKey] }
          : { ts: 0, armed: true };

      if (distM > radiusM + HYSTERESIS_M) {
        if (prev.armed === false) {
          alertsMap[alertKey] = { ...prev, armed: true };
          stateChanged = true;
        }
        continue;
      }

      const cooldownPassed = nowMs - Number(prev.ts || 0) >= COOLDOWN_MS;
      if (distM <= radiusM && prev.armed !== false && cooldownPassed) {
        if (!closestTrigger || distM < closestTrigger.distM) {
          closestTrigger = { target: t, distM, alertKey };
        }
      }
    }

    if (closestTrigger) {
      alertsMap[closestTrigger.alertKey] = { ts: nowMs, armed: false };
      stateChanged = true;
    }

    for (const [k, v] of Object.entries(alertsMap)) {
      if (v?.ts && nowMs - Number(v.ts) > 24 * 3600 * 1000 && v.armed !== false) {
        delete alertsMap[k];
        stateChanged = true;
      }
    }

    if (stateChanged) {
      await supabase
        .from("videographers")
        .update({ last_run_snapshot: { ...snap, runner_near_alerts: alertsMap } })
        .eq("telegram_id", vg.telegram_id);
    }

    if (closestTrigger) {
      const distStr = `${Math.max(5, Math.round(closestTrigger.distM))} m`;
      const vgToken = tokenMap.get(String(vg.telegram_id));
      const webUrl = vgToken
        ? `${cleanBase}/?mode=vg&token=${encodeURIComponent(vgToken)}`
        : `${cleanBase}/?mode=vg`;

      const textBody = [
        `🚨 <b>Pelari Sudah Dekat! (~${distStr})</b>`,
        "",
        ...buildRunnerTextInfoLines(runnerObj),
        `📍 <b>Dekat dengan:</b> ${escapeHtml(closestTrigger.target.label)}`,
        "",
        "🎬 <i>Siap-siap ambil gambar!</i>"
      ].join("\n");

      const kb = [
        [{ text: "✓ Tandai Sudah Bertemu", callback_data: `vg_mark_met_${runnerId}` }],
        [{ text: "🌐 Buka Web Videografer", url: webUrl }],
        [{ text: "🔕 Matikan Notif Telegram", callback_data: "vg_notif_off" }]
      ];

      // Khusus keterangan teks saja (tanpa foto/media)
      const ok = await sendTelegramTextOnly(vg.telegram_id, textBody, { inline_keyboard: kb });
      if (ok) sentCount += 1;
    }
  }

  return sentCount;
}

/**
 * Ketika Videografer bergerak (Live Tracking), cek DUA ARAH:
 * 1) Kirim notif teks ke pelari di sekitar bahwa Videografer sudah dekat.
 * 2) Kirim notif teks ke Videografer bahwa ada pelari (belum bertemu) di dekatnya.
 */
export async function checkAndNotifyRunnersNearLiveVg(supabase, vgObj, vgLat, vgLng, baseUrl) {
  if (!supabase || !vgObj?.telegram_id) return 0;
  if (!Number.isFinite(Number(vgLat)) || !Number.isFinite(Number(vgLng))) return 0;

  const nowMs = Date.now();
  const activeCutoffIso = new Date(nowMs - 20 * 60 * 1000).toISOString();

  const { data: activeRunners } = await supabase
    .from("runners")
    .select(
      "telegram_id, name, bib, category, community, gender, outfit_desc, outfit_photo_id, lat, lng, is_active, is_paused, is_met, updated_at"
    )
    .eq("is_active", true)
    .eq("is_paused", false)
    .not("lat", "is", null)
    .gte("updated_at", activeCutoffIso)
    .limit(60);

  if (!Array.isArray(activeRunners) || activeRunners.length === 0) return 0;

  const vgTarget = {
    key: `vg_live_${vgObj.telegram_id}`,
    vgId: Number(vgObj.telegram_id),
    lat: Number(vgLat),
    lng: Number(vgLng),
    label: `Live Tracking · ${vgObj.name || "Videografer"}`,
    vgName: vgObj.name || "Videografer",
    vgOutfit: vgObj.outfit_desc || ""
  };

  const nearbyRunners = activeRunners
    .filter((r) => String(r.telegram_id) !== String(vgObj.telegram_id))
    .map((r) => ({
      r,
      distM: haversineMeters(Number(r.lat), Number(r.lng), vgTarget.lat, vgTarget.lng)
    }))
    .filter((item) => Number.isFinite(item.distM) && item.distM <= 1050)
    .sort((a, b) => a.distM - b.distM)
    .slice(0, 6);

  let sentCount = 0;
  const freshVgObj = { ...vgObj, lat: Number(vgLat), lng: Number(vgLng), is_live: true };

  for (const item of nearbyRunners) {
    const okRunner = await checkAndNotifyRunnerNearVideographer(
      supabase,
      item.r,
      item.r.lat,
      item.r.lng,
      baseUrl,
      { targets: [vgTarget] }
    );
    if (okRunner) sentCount += 1;

    if (!item.r.is_met) {
      const okVg = await checkAndNotifyVideographersRunnerNear(
        supabase,
        item.r,
        item.r.lat,
        item.r.lng,
        baseUrl,
        { vgs: [freshVgObj], spots: [] }
      );
      if (okVg > 0) sentCount += okVg;
    }
  }
  return sentCount;
}
