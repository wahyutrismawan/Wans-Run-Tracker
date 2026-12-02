import crypto from "crypto";

function getRunnerAuthSecret() {
  return (
    process.env.RUNNER_AUTH_SECRET ||
    process.env.TELEGRAM_BOT_TOKEN ||
    process.env.SUPABASE_SECRET_KEY ||
    "wans-run-tracker-fallback-secret"
  );
}

export function makeRunnerToken(telegramId) {
  const uid = String(telegramId || "").trim();
  if (!uid) return "";
  return crypto
    .createHmac("sha256", getRunnerAuthSecret())
    .update(`wans_runner_v13:${uid}`)
    .digest("hex")
    .slice(0, 24);
}

export function verifyRunnerToken(telegramId, token) {
  const uid = String(telegramId || "").trim();
  const provided = String(token || "").trim();
  if (!uid || !provided || provided.length < 16) return false;
  const expected = makeRunnerToken(uid);
  if (expected.length !== provided.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(provided, "utf8"));
  } catch {
    return expected === provided;
  }
}

export function hasReusableLiveLocation(snap, nowMs = Date.now()) {
  if (!snap) return false;
  const msgId = snap.session_msg_id || snap.live_msg_id || null;
  if (!msgId) return false;
  if (snap.last_lat == null || snap.last_lng == null) return false;

  const lastLiveMs = snap.last_live_at ? new Date(snap.last_live_at).getTime() : 0;
  if (Number.isFinite(lastLiveMs) && lastLiveMs > 0 && nowMs - lastLiveMs <= 10 * 60 * 1000) {
    return true;
  }

  const savedMs = snap.saved_at ? new Date(snap.saved_at).getTime() : 0;
  if (!Number.isFinite(savedMs) || savedMs <= 0 || nowMs - savedMs > 8 * 3600 * 1000) {
    return false;
  }

  if (snap.live_expires_at) {
    const expMs = new Date(snap.live_expires_at).getTime();
    if (Number.isFinite(expMs) && expMs <= nowMs + 15000) {
      return false;
    }
  }
  return true;
}

export async function findReusableLiveLocationForUser(supabase, telegramId, nowMs = Date.now()) {
  const [{ data: vgRow }, { data: runnerRow }, { data: runnerProf }] = await Promise.all([
    supabase
      .from("videographers")
      .select("is_live, lat, lng, live_msg_id, live_expires_at, live_updated_at, last_run_snapshot")
      .eq("telegram_id", telegramId)
      .maybeSingle(),
    supabase
      .from("runners")
      .select("lat, lng, session_msg_id, live_expires_at, updated_at")
      .eq("telegram_id", telegramId)
      .maybeSingle(),
    supabase
      .from("runner_profiles")
      .select("last_run_snapshot")
      .eq("telegram_id", telegramId)
      .maybeSingle()
  ]);

  const candidates = [];

  if (vgRow?.live_msg_id && vgRow.lat != null && vgRow.lng != null) {
    const c = {
      session_msg_id: vgRow.live_msg_id,
      last_lat: vgRow.lat,
      last_lng: vgRow.lng,
      live_expires_at: vgRow.live_expires_at || null,
      last_live_at: vgRow.live_updated_at || null,
      saved_at: vgRow.live_updated_at || null
    };
    if (hasReusableLiveLocation(c, nowMs)) candidates.push(c);
  }

  if (vgRow?.last_run_snapshot && hasReusableLiveLocation(vgRow.last_run_snapshot, nowMs)) {
    const s = vgRow.last_run_snapshot;
    candidates.push({
      session_msg_id: s.session_msg_id || s.live_msg_id,
      last_lat: s.last_lat,
      last_lng: s.last_lng,
      live_expires_at: s.live_expires_at || null,
      last_live_at: s.last_live_at || s.saved_at || null,
      saved_at: s.saved_at || s.last_live_at || null
    });
  }

  if (runnerRow?.session_msg_id && runnerRow.lat != null && runnerRow.lng != null) {
    const c = {
      session_msg_id: runnerRow.session_msg_id,
      last_lat: runnerRow.lat,
      last_lng: runnerRow.lng,
      live_expires_at: runnerRow.live_expires_at || null,
      last_live_at: runnerRow.updated_at || null,
      saved_at: runnerRow.updated_at || null
    };
    if (hasReusableLiveLocation(c, nowMs)) candidates.push(c);
  }

  if (runnerProf?.last_run_snapshot && hasReusableLiveLocation(runnerProf.last_run_snapshot, nowMs)) {
    const s = runnerProf.last_run_snapshot;
    candidates.push({
      session_msg_id: s.session_msg_id || s.live_msg_id,
      last_lat: s.last_lat,
      last_lng: s.last_lng,
      live_expires_at: s.live_expires_at || null,
      last_live_at: s.last_live_at || s.saved_at || null,
      saved_at: s.saved_at || s.last_live_at || null
    });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const tA = new Date(a.last_live_at || a.saved_at || 0).getTime() || 0;
    const tB = new Date(b.last_live_at || b.saved_at || 0).getTime() || 0;
    return tB - tA;
  });

  return candidates[0];
}

export async function fetchActiveEventRoutes(supabase) {
  if (!supabase) return [];
  try {
    const { data, error } = await supabase
      .from("event_routes")
      .select("points")
      .eq("is_active", true)
      .order("id", { ascending: false })
      .limit(3);

    if (error || !Array.isArray(data)) return [];
    return data
      .map((r) => (Array.isArray(r?.points) && r.points.length >= 2 ? r.points : null))
      .filter(Boolean);
  } catch {
    return [];
  }
}
