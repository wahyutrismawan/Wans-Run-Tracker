import { createClient } from "@supabase/supabase-js";

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatPace(secPerKm) {
  if (!secPerKm || !Number.isFinite(secPerKm) || secPerKm <= 0 || secPerKm > 3600) {
    return "--:-- /km";
  }
  const mins = Math.floor(secPerKm / 60);
  const secs = Math.round(secPerKm % 60);
  if (secs === 60) return `${mins + 1}:00 /km`;
  return `${mins}:${String(secs).padStart(2, "0")} /km`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Mendukung berbagai format koordinat:
// "-6.2088, 106.8456 KM 5", "(-6.2088, 106.8456) Spot 1",
// "https://maps.google.com/?q=-6.2088,106.8456 Spot Finish", dll.
function parseCoordsAndLabel(input) {
  const cleaned = String(input || "").trim();
  if (!cleaned) return null;

  // Cek koordinat di dalam teks atau URL Google Maps
  const coordRegex = /(-?\d{1,2}\.\d{2,})\s*[,;\s]\s*(-?\d{1,3}\.\d{2,})/;
  const match = cleaned.match(coordRegex);
  if (!match) return null;

  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;

  // Ambil label dari sisa teks di luar URL/koordinat
  let remainder = cleaned
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(match[0], " ")
    .replace(/[()[\]|]/g, " ")
    .replace(/^[\s,\-:]+|[\s,\-:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return { lat, lng, label: remainder.slice(0, 60) };
}

function parseProfileInput(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;

  if (raw.includes("|")) {
    const parts = raw.split("|").map((s) => s.trim());
    return {
      name: (parts[0] || "").slice(0, 50),
      bib: (parts[1] || "").replace(/^#/, "").slice(0, 20),
      category: (parts[2] || "").slice(0, 30)
    };
  }

  const bibMatch = raw.match(/#([A-Za-z0-9-]+)/);
  if (bibMatch) {
    const bib = bibMatch[1].slice(0, 20);
    const before = raw.slice(0, bibMatch.index).trim();
    const after = raw.slice(bibMatch.index + bibMatch[0].length).trim();
    return {
      name: (before || raw).slice(0, 50),
      bib,
      category: after.slice(0, 30)
    };
  }

  return {
    name: raw.slice(0, 50),
    bib: null,
    category: null
  };
}

async function tgCall(method, payload) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    return await res.json();
  } catch (err) {
    console.error(`Telegram ${method} error:`, err);
    return null;
  }
}

async function sendMessage(chatId, text, replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgCall("sendMessage", payload);
}

async function sendPhoto(chatId, photoFileId, caption = "", replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    photo: photoFileId,
    caption: caption.slice(0, 1000),
    parse_mode: "HTML"
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgCall("sendPhoto", payload);
}

async function answerCallback(callbackQueryId, text = "", showAlert = false) {
  if (!callbackQueryId) return;
  return tgCall("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    text: text.slice(0, 195),
    show_alert: showAlert
  });
}

function getRunnerMainMenu() {
  return {
    inline_keyboard: [
      [{ text: "📝 Nama, No BIB & Kategori", callback_data: "runner_set_profile" }],
      [{ text: "👕 Foto/Ciri Outfit & Gender", callback_data: "runner_set_outfit" }],
      [{ text: "📍 Mulai Live Location", callback_data: "runner_live_guide" }],
      [{ text: "🎥 Posisi & Ciri Videografer", callback_data: "view_videographer" }],
      [{ text: "🛑 Stop Tracking", callback_data: "runner_stop" }]
    ]
  };
}

function getLiveActiveMenu() {
  return {
    inline_keyboard: [
      [{ text: "🛑 Stop Tracking", callback_data: "runner_stop" }],
      [
        { text: "📝 Ubah Nama & No BIB", callback_data: "runner_set_profile" },
        { text: "👕 Update Outfit", callback_data: "runner_set_outfit" }
      ],
      [{ text: "🎥 Posisi & Ciri Videografer", callback_data: "view_videographer" }]
    ]
  };
}

function getVideographerMenu() {
  return {
    inline_keyboard: [
      [{ text: "📍 Tambah Lokasi Stay (/stay)", callback_data: "vg_add_spot" }],
      [{ text: "📋 Kelola / Hapus Titik Stay", callback_data: "vg_list_spots" }],
      [
        { text: "📝 Ubah Nama", callback_data: "vg_set_name" },
        { text: "👕 Outfit & Foto", callback_data: "vg_set_outfit" }
      ],
      [{ text: "👁️ Preview Info Videografer", callback_data: "view_videographer" }],
      [{ text: "🏃 Pindah ke Menu Pelari", callback_data: "menu_runner" }]
    ]
  };
}

function getGenderKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "👨 Laki-laki", callback_data: "runner_gender_Laki-laki" },
        { text: "👩 Perempuan", callback_data: "runner_gender_Perempuan" }
      ],
      [{ text: "⬅️ Menu Utama", callback_data: "menu_runner" }]
    ]
  };
}

function getDefaultName(from) {
  return (
    [from?.first_name, from?.last_name].filter(Boolean).join(" ").trim() ||
    from?.username ||
    `User ${String(from?.id || "").slice(-4)}`
  );
}

// =========================================================================
// SESSION ROLE & STATE MANAGEMENT (Single Source of Truth)
// =========================================================================
async function getSession(supabase, telegramId) {
  const { data, error } = await supabase
    .from("user_sessions")
    .select("*")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  if (error) {
    console.error("getSession error:", error);
    return { telegram_id: telegramId, role: "runner", bot_state: "", _error: error };
  }

  return data || { telegram_id: telegramId, role: "runner", bot_state: "" };
}

async function setSession(supabase, telegramId, role, botState = "") {
  const { error } = await supabase.from("user_sessions").upsert(
    {
      telegram_id: telegramId,
      role,
      bot_state: botState,
      updated_at: new Date().toISOString()
    },
    { onConflict: "telegram_id" }
  );

  if (error) {
    console.error("setSession error:", error);
  }
  return error;
}

async function upsertRunner(supabase, telegramId, defaultName, patch = {}) {
  const { data: existing, error: selErr } = await supabase
    .from("runners")
    .select("*")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  if (selErr) return { data: null, error: selErr };

  if (existing) {
    const { data, error } = await supabase
      .from("runners")
      .update({
        ...patch,
        updated_at: new Date().toISOString()
      })
      .eq("telegram_id", telegramId)
      .select()
      .maybeSingle();
    return { data, error };
  }

  const { data, error } = await supabase
    .from("runners")
    .insert({
      telegram_id: telegramId,
      name: patch.name || defaultName,
      is_active: false,
      ...patch,
      updated_at: new Date().toISOString()
    })
    .select()
    .maybeSingle();
  return { data, error };
}

async function upsertVideographer(supabase, telegramId, defaultName, patch = {}) {
  const { data: existing, error: selErr } = await supabase
    .from("videographers")
    .select("*")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  if (selErr) return { data: null, error: selErr };

  if (existing) {
    const { data, error } = await supabase
      .from("videographers")
      .update({
        ...patch,
        updated_at: new Date().toISOString()
      })
      .eq("telegram_id", telegramId)
      .select()
      .maybeSingle();
    return { data, error };
  }

  const { data, error } = await supabase
    .from("videographers")
    .insert({
      telegram_id: telegramId,
      name: patch.name || defaultName,
      ...patch,
      updated_at: new Date().toISOString()
    })
    .select()
    .maybeSingle();
  return { data, error };
}

async function notifyDbError(chatId, action, error) {
  console.error(`DB Error [${action}]:`, error);
  await sendMessage(
    chatId,
    `⚠️ <b>Gagal menyimpan (${escapeHtml(action)}).</b>\nDetail: <code>${escapeHtml(error?.message || "Unknown DB error")}</code>\n\nPastikan kode SQL terbaru di Supabase sudah dijalankan.`
  );
}

async function sendRunnerWelcome(chatId, runner) {
  const profileLines = [];
  if (runner) {
    profileLines.push(`• <b>Nama:</b> ${escapeHtml(runner.name || "-")}`);
    if (runner.bib) profileLines.push(`• <b>No BIB:</b> #${escapeHtml(runner.bib)}`);
    if (runner.category) profileLines.push(`• <b>Kategori:</b> ${escapeHtml(runner.category)}`);
    if (runner.gender) profileLines.push(`• <b>Gender:</b> ${escapeHtml(runner.gender)}`);
    if (runner.outfit_desc) profileLines.push(`• <b>Outfit:</b> ${escapeHtml(runner.outfit_desc)}`);
    if (runner.outfit_photo_id) profileLines.push(`• <b>Foto Outfit:</b> ✅ Sudah terunggah`);
  }

  const text = [
    "<b>🏃 Wans Run Tracker — Menu Pelari</b>",
    "Lengkapi data kamu agar tim <b>@wans_visual</b> mudah mengenalimu di rute, lalu aktifkan Live Location.",
    ...(profileLines.length ? ["", "<b>Data kamu saat ini:</b>", ...profileLines] : []),
    "",
    "Pilih menu di bawah ini:"
  ].join("\n");

  await sendMessage(chatId, text, runner?.is_active ? getLiveActiveMenu() : getRunnerMainMenu());
}

async function sendVideographerWelcome(supabase, chatId, vg) {
  const { data: spots } = await supabase
    .from("videographer_spots")
    .select("*")
    .eq("telegram_id", vg.telegram_id)
    .order("id", { ascending: true });

  const spotCount = spots?.length || 0;
  const text = [
    "<b>🎥 Mode Videografer Aktif</b>",
    "",
    `• <b>Nama:</b> ${escapeHtml(vg.name)}`,
    `• <b>Ciri Outfit:</b> ${escapeHtml(vg.outfit_desc || "Belum diisi")}`,
    `• <b>Foto Outfit:</b> ${vg.outfit_photo_id ? "✅ Sudah terunggah" : "Belum ada"}`,
    `• <b>Titik Stay Aktif:</b> ${spotCount} lokasi`,
    "",
    "Gunakan tombol di bawah atau ketik <code>/stay lat, lng Nama Spot</code>:"
  ].join("\n");

  await sendMessage(chatId, text, getVideographerMenu());
}

async function sendVideographerInfoToUser(supabase, chatId, currentRole = "runner") {
  const [{ data: vgs, error: vErr }, { data: spots, error: sErr }] = await Promise.all([
    supabase.from("videographers").select("*").order("updated_at", { ascending: false }),
    supabase.from("videographer_spots").select("*").order("id", { ascending: true })
  ]);

  if (vErr || sErr) {
    await notifyDbError(chatId, "membaca info videografer", vErr || sErr);
    return;
  }

  const returnMenu = currentRole === "videographer" ? getVideographerMenu() : getRunnerMainMenu();

  if ((!vgs || vgs.length === 0) && (!spots || spots.length === 0)) {
    await sendMessage(
      chatId,
      "ℹ️ Info posisi dan ciri-ciri videografer belum ditambahkan.",
      returnMenu
    );
    return;
  }

  const spotsByVg = new Map();
  for (const s of spots || []) {
    const key = String(s.telegram_id);
    if (!spotsByVg.has(key)) spotsByVg.set(key, []);
    spotsByVg.get(key).push(s);
  }

  for (const vg of vgs || []) {
    const vgSpots = spotsByVg.get(String(vg.telegram_id)) || [];
    const lines = [
      `<b>🎥 Videografer: ${escapeHtml(vg.name)}</b>`,
      `👕 <b>Ciri Outfit:</b> ${escapeHtml(vg.outfit_desc || "Belum diisi")}`,
      ""
    ];

    if (vgSpots.length > 0) {
      lines.push("<b>📍 Titik Stay Videografer:</b>");
      vgSpots.forEach((sp, idx) => {
        const mapsUrl = `https://www.google.com/maps?q=${sp.lat},${sp.lng}`;
        lines.push(
          `${idx + 1}. <b>${escapeHtml(sp.label)}</b> — <a href="${mapsUrl}">Buka Google Maps</a>`
        );
      });
    } else {
      lines.push("📍 <i>Belum ada titik stay yang dipasang.</i>");
    }

    const msgText = lines.join("\n");
    if (vg.outfit_photo_id && msgText.length <= 950) {
      await sendPhoto(chatId, vg.outfit_photo_id, msgText);
    } else {
      if (vg.outfit_photo_id) {
        await sendPhoto(chatId, vg.outfit_photo_id, `📸 Foto Outfit Videografer: ${escapeHtml(vg.name)}`);
      }
      await sendMessage(chatId, msgText);
    }
  }

  await sendMessage(
    chatId,
    currentRole === "videographer" ? "Kembali ke menu videografer:" : "Ada lagi yang ingin diatur?",
    returnMenu
  );
}

// Hentikan tracking -> HAPUS data pelari dari website & peta secara otomatis
async function handleStopTracking(supabase, telegramId, chatId, callbackQueryId = null, fromNativeStop = false) {
  const { data: existing } = await supabase
    .from("runners")
    .select("name, bib, total_distance_m, avg_pace_sec")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  // Hapus track_points & baris runner agar langsung hilang dari website & popup
  await supabase.from("track_points").delete().eq("telegram_id", telegramId);
  const { error: delErr } = await supabase.from("runners").delete().eq("telegram_id", telegramId);
  if (delErr) {
    console.error("Delete runner on stop error:", delErr);
  }

  await setSession(supabase, telegramId, "runner", "");

  if (callbackQueryId) {
    await answerCallback(
      callbackQueryId,
      "🎉 Terima kasih sudah berlari! Standby menunggu preview foto/video di Google Foto & pantau info di IG @wans_visual.",
      true
    );
  }

  const km = ((existing?.total_distance_m || 0) / 1000).toFixed(2);
  const pace = formatPace(existing?.avg_pace_sec);

  const thankYouLines = [
    "<b>🏁 Tracking Dihentikan — Terima Kasih!</b>",
    "",
    ...(existing
      ? [
          `📏 Jarak tercatat: <b>${km} km</b>`,
          `⏱️ Average Pace: <b>${pace}</b>`,
          ""
        ]
      : []),
    "Data lokasi kamu di website tracking sudah <b>otomatis dihapus</b> demi privasi.",
    "",
    "Terima kasih sudah berpartisipasi! 🙌",
    "Silakan <b>standby menunggu preview foto/video</b> yang linknya akan dishare melalui <b>Google Foto</b>, dan terus pantau informasi di Instagram <b>@wans_visual</b>.",
    ...(!fromNativeStop
      ? ["", "🔒 <i>Jangan lupa tekan juga <b>Stop Sharing</b> pada pesan Live Location di Telegram ya.</i>"]
      : [])
  ];

  await sendMessage(chatId, thankYouLines.join("\n"), {
    inline_keyboard: [
      [{ text: "📷 Buka Instagram @wans_visual", url: "https://instagram.com/wans_visual" }],
      [{ text: "🏠 Menu Utama Pelari", callback_data: "menu_runner" }]
    ]
  });
}

async function addVideographerSpot(supabase, telegramId, defaultName, chatId, lat, lng, customLabel) {
  // Pastikan record videographer ada dulu sebelum insert spot
  const { error: vgErr } = await upsertVideographer(supabase, telegramId, defaultName, {});
  if (vgErr) {
    await notifyDbError(chatId, "membuat profil videografer", vgErr);
    return;
  }

  const { data: existingSpots } = await supabase
    .from("videographer_spots")
    .select("id")
    .eq("telegram_id", telegramId);

  const nextNum = (existingSpots?.length || 0) + 1;
  const label = customLabel || `Titik Stay #${nextNum}`;

  const { error: spotErr } = await supabase.from("videographer_spots").insert({
    telegram_id: telegramId,
    label,
    lat,
    lng
  });

  // Tetap di mode videografer!
  await setSession(supabase, telegramId, "videographer", "");

  if (spotErr) {
    await notifyDbError(chatId, "menyimpan titik stay", spotErr);
    return;
  }

  const mapsUrl = `https://www.google.com/maps?q=${lat},${lng}`;
  await sendMessage(
    chatId,
    [
      "✅ <b>Titik Stay Berhasil Disimpan!</b>",
      `• <b>Nama Spot:</b> ${escapeHtml(label)}`,
      `• <b>Koordinat:</b> <code>${lat.toFixed(6)}, ${lng.toFixed(6)}</code>`,
      `• <a href="${mapsUrl}">Cek di Google Maps</a>`,
      "",
      `Total titik stay kamu sekarang: <b>${nextNum} lokasi</b>. Kamu tetap berada di <b>Mode Videografer</b>.`
    ].join("\n"),
    getVideographerMenu()
  );
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      status: "OK",
      message: "Webhook Telegram Wans Run Tracker v3 aktif."
    });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseSecretKey) {
    console.error("SUPABASE_URL atau SUPABASE_SECRET_KEY belum diset.");
    return res.status(200).json({ ok: false, error: "Server misconfigured" });
  }

  const supabase = createClient(supabaseUrl, supabaseSecretKey, {
    auth: { persistSession: false }
  });

  try {
    const update = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    if (!update) return res.status(200).json({ ok: true });

    // =========================================================================
    // 1. TANGANI TOMBOL INTERAKTIF (CALLBACK QUERY)
    // =========================================================================
    if (update.callback_query) {
      const cb = update.callback_query;
      const data = cb.data || "";
      const telegramId = cb.from.id;
      const chatId = cb.message?.chat?.id || telegramId;
      const defaultName = getDefaultName(cb.from);
      const session = await getSession(supabase, telegramId);

      if (data === "runner_stop") {
        await handleStopTracking(supabase, telegramId, chatId, cb.id, false);
        return res.status(200).json({ ok: true });
      }

      if (data === "menu_runner") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "runner", "");
        const { data: runner } = await supabase
          .from("runners")
          .select("*")
          .eq("telegram_id", telegramId)
          .maybeSingle();
        await sendRunnerWelcome(chatId, runner);
        return res.status(200).json({ ok: true });
      }

      if (data === "menu_videografer") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "");
        const { data: vg, error: vgErr } = await upsertVideographer(supabase, telegramId, defaultName, {});
        if (vgErr) {
          await notifyDbError(chatId, "membuka mode videografer", vgErr);
          return res.status(200).json({ ok: true });
        }
        await sendVideographerWelcome(supabase, chatId, vg);
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_set_profile") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "runner", "awaiting_profile");
        await sendMessage(
          chatId,
          [
            "<b>📝 Atur Nama, No BIB & Kategori</b>",
            "Ketik dan kirim data kamu dengan pemisah garis tegak <code>|</code>:",
            "",
            "<code>Nama | No BIB | Kategori</code>",
            "",
            "<b>Contoh:</b>",
            "• <code>Wahyu Rismawan | 1042 | 10K</code>",
            "• <code>Wahyu Rismawan | 1042</code> (tanpa kategori)"
          ].join("\n"),
          { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_runner" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_set_outfit") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "runner", "awaiting_outfit");
        await sendMessage(
          chatId,
          [
            "<b>👕 Foto Outfit, Ciri-ciri & Gender</b>",
            "",
            "1️⃣ Pilih <b>Gender</b> lewat tombol di bawah.",
            "2️⃣ Kirim <b>Foto Outfit</b> kamu (boleh sekalian tulis ciri outfit di caption), <i>atau</i> ketik ciri-ciri outfit kamu di chat ini.",
            "",
            "<i>Contoh: Jersey navy, celana hitam, sepatu hijau neon, topi putih</i>"
          ].join("\n"),
          getGenderKeyboard()
        );
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("runner_gender_")) {
        const gender = data.replace("runner_gender_", "");
        const { error } = await upsertRunner(supabase, telegramId, defaultName, { gender });
        if (error) {
          await answerCallback(cb.id, "Gagal menyimpan gender");
          await notifyDbError(chatId, "menyimpan gender", error);
          return res.status(200).json({ ok: true });
        }
        await setSession(supabase, telegramId, "runner", "awaiting_outfit");
        await answerCallback(cb.id, `✅ Gender disimpan: ${gender}`);
        await sendMessage(
          chatId,
          `✅ Gender diatur ke <b>${escapeHtml(gender)}</b>.\n\nSekarang kirim <b>Foto Outfit</b> (boleh pakai caption) atau ketik <b>ciri-ciri outfit</b> kamu. Jika sudah selesai, tekan tombol di bawah.`,
          { inline_keyboard: [[{ text: "✅ Selesai & Kembali ke Menu", callback_data: "menu_runner" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_live_guide") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "runner", "");
        await sendMessage(
          chatId,
          [
            "<b>📍 Cara Mengaktifkan Live Location</b>",
            "",
            "1. Tekan ikon <b>klip 📎</b> (lampiran) di kolom chat bawah",
            "2. Pilih menu <b>Location</b>",
            "3. Pilih <b>Share My Live Location</b> <i>(jangan Send My Current Location)</i>",
            "4. Pilih durasi lari (misal <b>1 jam</b> atau <b>8 jam</b>), lalu tekan <b>Share</b>",
            "",
            "Begitu dikirim, posisi, garis rute, dan <b>Average Pace</b> kamu langsung tampil di peta tracking!"
          ].join("\n"),
          getRunnerMainMenu()
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "view_videographer") {
        await answerCallback(cb.id);
        // Pertahankan role saat ini agar videografer tidak terlempar ke menu pelari
        await sendVideographerInfoToUser(supabase, chatId, session.role);
        return res.status(200).json({ ok: true });
      }

      // --- Callback khusus Videografer (selalu kunci role = 'videographer') ---
      if (data === "vg_add_spot") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "awaiting_stay");
        await sendMessage(
          chatId,
          [
            "<b>📍 Tambah Titik Stay Videografer</b>",
            "Kamu bisa menambahkan lebih dari 1 titik stay. Pilih cara paling gampang:",
            "",
            "1. Ketik: <code>/stay -6.2088, 106.8456 KM 5 Bundaran HI</code>",
            "2. Atau langsung tempel koordinat / link Google Maps + nama spot",
            "3. Atau kirim <b>Location Pin</b> langsung dari Telegram (📎 → Location → Send Selected Location)"
          ].join("\n"),
          { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_videografer" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_list_spots") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "");
        const { data: spots, error: sErr } = await supabase
          .from("videographer_spots")
          .select("*")
          .eq("telegram_id", telegramId)
          .order("id", { ascending: true });

        if (sErr) {
          await notifyDbError(chatId, "membaca titik stay", sErr);
          return res.status(200).json({ ok: true });
        }

        if (!spots || spots.length === 0) {
          await sendMessage(chatId, "Belum ada titik stay yang tersimpan.", getVideographerMenu());
          return res.status(200).json({ ok: true });
        }

        const lines = ["<b>📋 Daftar Titik Stay Kamu:</b>", ""];
        const keyboard = [];
        spots.forEach((sp, idx) => {
          lines.push(
            `${idx + 1}. <b>${escapeHtml(sp.label)}</b> (<code>${sp.lat.toFixed(5)}, ${sp.lng.toFixed(5)}</code>)`
          );
          keyboard.push([
            { text: `🗑️ Hapus: ${sp.label.slice(0, 28)}`, callback_data: `vg_del_spot_${sp.id}` }
          ]);
        });
        keyboard.push([{ text: "📍 Tambah Titik Lagi", callback_data: "vg_add_spot" }]);
        keyboard.push([{ text: "⬅️ Menu Videografer", callback_data: "menu_videografer" }]);

        await sendMessage(chatId, lines.join("\n"), { inline_keyboard: keyboard });
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("vg_del_spot_")) {
        const spotId = Number(data.replace("vg_del_spot_", ""));
        if (spotId) {
          await supabase
            .from("videographer_spots")
            .delete()
            .eq("id", spotId)
            .eq("telegram_id", telegramId);
        }
        await setSession(supabase, telegramId, "videographer", "");
        await answerCallback(cb.id, "🗑️ Titik stay dihapus.");
        const { data: vg } = await upsertVideographer(supabase, telegramId, defaultName, {});
        if (vg) await sendVideographerWelcome(supabase, chatId, vg);
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_set_name") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "awaiting_vg_name");
        await sendMessage(
          chatId,
          "<b>📝 Ubah Nama Videografer</b>\nKetik nama tampilan videografer yang ingin ditampilkan di peta (misal: <code>Wans Visual - Cam 1</code>):",
          { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_videografer" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_set_outfit") {
        await answerCallback(cb.id);
        await setSession(supabase, telegramId, "videographer", "awaiting_vg_outfit");
        await sendMessage(
          chatId,
          [
            "<b>👕 Update Ciri Outfit & Foto Videografer</b>",
            "",
            "Kirim <b>Foto Outfit</b> kamu (boleh sekalian isi caption ciri-ciri outfit), <i>atau</i> ketik deskripsi ciri-ciri outfit & gear kamu di chat ini.",
            "Kamu bisa mengirim teks lalu lanjut mengirim foto (atau sebaliknya)—bot tetap di Mode Videografer.",
            "",
            "<i>Contoh: Kaos hitam wans_visual, topi krem, kamera Sony + tripod</i>"
          ].join("\n"),
          { inline_keyboard: [[{ text: "✅ Selesai / Kembali", callback_data: "menu_videografer" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      await answerCallback(cb.id);
      return res.status(200).json({ ok: true });
    }

    // =========================================================================
    // 2. TANGANI PESAN (MESSAGE / EDITED_MESSAGE)
    // =========================================================================
    const msg = update.message || update.edited_message;
    const isEdited = Boolean(update.edited_message);
    if (!msg || !msg.from) return res.status(200).json({ ok: true });

    const telegramId = msg.from.id;
    const chatId = msg.chat?.id || telegramId;
    const defaultName = getDefaultName(msg.from);

    const session = await getSession(supabase, telegramId);
    const currentRole = session.role || "runner";
    const currentState = session.bot_state || "";

    // -------------------------------------------------------------------------
    // A. PERINTAH SLASH & TEKS (Pesan baru)
    // -------------------------------------------------------------------------
    if (!isEdited && typeof msg.text === "string") {
      const text = msg.text.trim();

      // Masuk Mode Videografer
      if (/^\/start\s+videografer\b/i.test(text) || /^\/videografer\b/i.test(text)) {
        await setSession(supabase, telegramId, "videographer", "");
        const { data: vg, error: vgErr } = await upsertVideographer(supabase, telegramId, defaultName, {});
        if (vgErr) {
          await notifyDbError(chatId, "membuka mode videografer", vgErr);
          return res.status(200).json({ ok: true });
        }
        await sendVideographerWelcome(supabase, chatId, vg);
        return res.status(200).json({ ok: true });
      }

      // Masuk Mode Pelari
      if (/^\/(start|help)\b/i.test(text)) {
        await setSession(supabase, telegramId, "runner", "");
        const { data: runnerRow } = await supabase
          .from("runners")
          .select("*")
          .eq("telegram_id", telegramId)
          .maybeSingle();
        await sendRunnerWelcome(chatId, runnerRow);
        return res.status(200).json({ ok: true });
      }

      // Perintah /stay koordinat [nama spot] -> otomatis kunci ke Mode Videografer
      if (/^\/stay\b/i.test(text)) {
        const arg = text.replace(/^\/stay\s*/i, "").trim();
        const parsed = parseCoordsAndLabel(arg);
        if (!parsed) {
          await setSession(supabase, telegramId, "videographer", "awaiting_stay");
          await sendMessage(
            chatId,
            [
              "⚠️ Format koordinat belum terbaca.",
              "Contoh penggunaan:",
              "<code>/stay -6.2088, 106.8456 KM 5 Bundaran HI</code>",
              "atau cukup:",
              "<code>/stay -6.2088, 106.8456</code>"
            ].join("\n"),
            getVideographerMenu()
          );
          return res.status(200).json({ ok: true });
        }

        await addVideographerSpot(
          supabase,
          telegramId,
          defaultName,
          chatId,
          parsed.lat,
          parsed.lng,
          parsed.label
        );
        return res.status(200).json({ ok: true });
      }

      // Perintah /stop
      if (/^\/stop\b/i.test(text)) {
        await handleStopTracking(supabase, telegramId, chatId, null, false);
        return res.status(200).json({ ok: true });
      }

      // Perintah /nama (shortcut pelari)
      if (/^\/(nama|setname)\b/i.test(text)) {
        const arg = text.replace(/^\/(nama|setname)\s*/i, "").trim();
        const parsed = parseProfileInput(arg);
        if (!parsed || !parsed.name) {
          await sendMessage(chatId, "Contoh format:\n<code>/nama Wahyu | 1042 | 10K</code>");
          return res.status(200).json({ ok: true });
        }

        const patch = { name: parsed.name };
        if (parsed.bib !== null) patch.bib = parsed.bib;
        if (parsed.category !== null) patch.category = parsed.category;

        const { data: updated, error } = await upsertRunner(supabase, telegramId, defaultName, patch);
        if (error) {
          await notifyDbError(chatId, "menyimpan nama & BIB", error);
          return res.status(200).json({ ok: true });
        }

        await setSession(supabase, telegramId, "runner", "");
        await sendMessage(
          chatId,
          `✅ Profil diperbarui: <b>${escapeHtml(updated.name)}</b>${updated.bib ? ` (#${escapeHtml(updated.bib)})` : ""}${updated.category ? ` · ${escapeHtml(updated.category)}` : ""}.`,
          updated.is_active ? getLiveActiveMenu() : getRunnerMainMenu()
        );
        return res.status(200).json({ ok: true });
      }

      // Perintah /reset
      if (/^\/reset\b/i.test(text)) {
        const { data: runnerRow } = await supabase
          .from("runners")
          .select("*")
          .eq("telegram_id", telegramId)
          .maybeSingle();

        if (runnerRow) {
          const nowIso = new Date().toISOString();
          await supabase.from("track_points").delete().eq("telegram_id", telegramId);
          await supabase
            .from("runners")
            .update({
              total_distance_m: 0,
              avg_pace_sec: 0,
              started_at: nowIso,
              updated_at: nowIso
            })
            .eq("telegram_id", telegramId);

          if (runnerRow.lat != null && runnerRow.lng != null) {
            await supabase.from("track_points").insert({
              telegram_id: telegramId,
              lat: runnerRow.lat,
              lng: runnerRow.lng,
              recorded_at: nowIso
            });
          }

          await sendMessage(
            chatId,
            "🔄 Jarak, garis rute, dan Average Pace direset ke 0.",
            runnerRow.is_active ? getLiveActiveMenu() : getRunnerMainMenu()
          );
        } else {
          await sendMessage(chatId, "Belum ada sesi aktif.", getRunnerMainMenu());
        }
        return res.status(200).json({ ok: true });
      }

      // --- Tangani balasan teks sesuai ROLE & STATE ---
      if (currentRole === "videographer") {
        if (currentState === "awaiting_stay") {
          const parsed = parseCoordsAndLabel(text);
          if (!parsed) {
            await sendMessage(
              chatId,
              "⚠️ Koordinat tidak terbaca. Kirim format seperti <code>-6.2088, 106.8456 Spot KM 5</code> atau kirim <b>Location Pin</b> langsung.",
              { inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_videografer" }]] }
            );
            return res.status(200).json({ ok: true });
          }
          await addVideographerSpot(
            supabase,
            telegramId,
            defaultName,
            chatId,
            parsed.lat,
            parsed.lng,
            parsed.label
          );
          return res.status(200).json({ ok: true });
        }

        if (currentState === "awaiting_vg_name") {
          const newName = text.slice(0, 50);
          const { error } = await upsertVideographer(supabase, telegramId, defaultName, {
            name: newName
          });
          if (error) {
            await notifyDbError(chatId, "menyimpan nama videografer", error);
            return res.status(200).json({ ok: true });
          }
          await setSession(supabase, telegramId, "videographer", "");
          await sendMessage(
            chatId,
            `✅ Nama videografer diubah menjadi <b>${escapeHtml(newName)}</b>.`,
            getVideographerMenu()
          );
          return res.status(200).json({ ok: true });
        }

        if (currentState === "awaiting_vg_outfit") {
          const { error } = await upsertVideographer(supabase, telegramId, defaultName, {
            outfit_desc: text.slice(0, 300)
          });
          if (error) {
            await notifyDbError(chatId, "menyimpan ciri outfit videografer", error);
            return res.status(200).json({ ok: true });
          }
          // Tetap di mode videografer & tetap siap terima foto jika user langsung kirim foto berikutnya
          await setSession(supabase, telegramId, "videographer", "awaiting_vg_outfit");
          await sendMessage(
            chatId,
            `✅ Ciri outfit videografer disimpan:\n<i>"${escapeHtml(text.slice(0, 300))}"</i>\n\nJika ingin melampirkan <b>foto outfit</b>, langsung kirim fotonya sekarang — atau tekan tombol selesai di bawah.`,
            { inline_keyboard: [[{ text: "✅ Selesai & Menu Videografer", callback_data: "menu_videografer" }]] }
          );
          return res.status(200).json({ ok: true });
        }

        // Jika teks mengandung koordinat meskipun belum klik tombol, tetap bantu simpan sebagai spot stay!
        const maybeCoords = parseCoordsAndLabel(text);
        if (maybeCoords) {
          await addVideographerSpot(
            supabase,
            telegramId,
            defaultName,
            chatId,
            maybeCoords.lat,
            maybeCoords.lng,
            maybeCoords.label
          );
          return res.status(200).json({ ok: true });
        }

        // Teks lain saat dalam mode videografer -> TETAP tampilkan menu videografer!
        const { data: vg } = await upsertVideographer(supabase, telegramId, defaultName, {});
        if (vg) await sendVideographerWelcome(supabase, chatId, vg);
        return res.status(200).json({ ok: true });
      }

      // --- Role Pelari ---
      if (currentState === "awaiting_profile") {
        const parsed = parseProfileInput(text);
        if (!parsed || !parsed.name) {
          await sendMessage(chatId, "Ketik data dengan format: <code>Nama | No BIB | Kategori</code>");
          return res.status(200).json({ ok: true });
        }

        const patch = { name: parsed.name };
        if (parsed.bib !== null) patch.bib = parsed.bib;
        if (parsed.category !== null) patch.category = parsed.category;

        const { data: updated, error } = await upsertRunner(supabase, telegramId, defaultName, patch);
        if (error) {
          await notifyDbError(chatId, "menyimpan profil pelari", error);
          return res.status(200).json({ ok: true });
        }

        await setSession(supabase, telegramId, "runner", "");
        const summary = [
          "✅ <b>Data Pelari Berhasil Disimpan!</b>",
          `• <b>Nama:</b> ${escapeHtml(updated.name)}`,
          `• <b>No BIB:</b> ${updated.bib ? `#${escapeHtml(updated.bib)}` : "-"}`,
          `• <b>Kategori:</b> ${escapeHtml(updated.category || "-")}`
        ].join("\n");

        await sendMessage(
          chatId,
          summary,
          updated.is_active ? getLiveActiveMenu() : getRunnerMainMenu()
        );
        return res.status(200).json({ ok: true });
      }

      if (currentState === "awaiting_outfit") {
        const { data: updated, error } = await upsertRunner(supabase, telegramId, defaultName, {
          outfit_desc: text.slice(0, 300)
        });
        if (error) {
          await notifyDbError(chatId, "menyimpan ciri outfit pelari", error);
          return res.status(200).json({ ok: true });
        }

        await setSession(supabase, telegramId, "runner", "awaiting_outfit");
        await sendMessage(
          chatId,
          `✅ <b>Ciri outfit kamu disimpan:</b>\n<i>"${escapeHtml(text.slice(0, 300))}"</i>\n\nKalau mau tambah <b>foto outfit</b>, langsung kirim fotonya sekarang — atau tekan selesai.`,
          { inline_keyboard: [[{ text: "✅ Selesai & Kembali ke Menu", callback_data: "menu_runner" }]] }
        );
        return res.status(200).json({ ok: true });
      }

      // Teks umum dalam mode pelari
      const { data: runnerRow } = await supabase
        .from("runners")
        .select("*")
        .eq("telegram_id", telegramId)
        .maybeSingle();
      await sendRunnerWelcome(chatId, runnerRow);
      return res.status(200).json({ ok: true });
    }

    // -------------------------------------------------------------------------
    // B. TANGANI FOTO (Konsisten mengikuti ROLE aktif: Videografer vs Pelari)
    // -------------------------------------------------------------------------
    if (!isEdited && Array.isArray(msg.photo) && msg.photo.length > 0) {
      const largestPhoto = msg.photo[msg.photo.length - 1];
      const fileId = largestPhoto.file_id;
      const caption = (msg.caption || "").trim().slice(0, 300);

      if (currentRole === "videographer") {
        const patch = { outfit_photo_id: fileId };
        if (caption) patch.outfit_desc = caption;

        const { error } = await upsertVideographer(supabase, telegramId, defaultName, patch);
        if (error) {
          await notifyDbError(chatId, "menyimpan foto outfit videografer", error);
          return res.status(200).json({ ok: true });
        }

        await setSession(supabase, telegramId, "videographer", "");
        await sendMessage(
          chatId,
          `✅ <b>Foto outfit videografer berhasil disimpan!</b>${caption ? `\nCiri outfit: <i>"${escapeHtml(caption)}"</i>` : ""}`,
          getVideographerMenu()
        );
        return res.status(200).json({ ok: true });
      }

      // Role Pelari
      const patch = { outfit_photo_id: fileId };
      if (caption) patch.outfit_desc = caption;

      const { data: updated, error } = await upsertRunner(supabase, telegramId, defaultName, patch);
      if (error) {
        await notifyDbError(chatId, "menyimpan foto outfit pelari", error);
        return res.status(200).json({ ok: true });
      }

      await setSession(supabase, telegramId, "runner", "");
      await sendMessage(
        chatId,
        `✅ <b>Foto outfit kamu berhasil disimpan!</b>${caption ? `\nCiri outfit: <i>"${escapeHtml(caption)}"</i>` : "\nKamu juga bisa menambahkan keterangan teks lewat tombol Outfit."}`,
        updated.is_active ? getLiveActiveMenu() : getRunnerMainMenu()
      );
      return res.status(200).json({ ok: true });
    }

    // -------------------------------------------------------------------------
    // C. TANGANI LOKASI (Stay Pin Videografer ATAU Live Location Pelari)
    // -------------------------------------------------------------------------
    if (msg.location) {
      const lat = msg.location.latitude;
      const lng = msg.location.longitude;
      const msgId = msg.message_id;
      const isLive = Boolean(msg.location.live_period);

      // 1) Jika user di mode Videografer dan mengirim Location Pin biasa -> simpan sbg Titik Stay
      if (!isEdited && !isLive && currentRole === "videographer") {
        await addVideographerSpot(supabase, telegramId, defaultName, chatId, lat, lng, "");
        return res.status(200).json({ ok: true });
      }

      // 2) Deteksi tombol "Stop Sharing" bawaan Telegram pada pesan Live Location
      // Saat user klik Stop Sharing di Telegram, Telegram kirim edited_message tanpa live_period
      if (isEdited && !isLive) {
        const { data: activeRunner } = await supabase
          .from("runners")
          .select("telegram_id")
          .eq("telegram_id", telegramId)
          .maybeSingle();

        if (activeRunner) {
          await handleStopTracking(supabase, telegramId, chatId, null, true);
        }
        return res.status(200).json({ ok: true });
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const { data: existing } = await supabase
        .from("runners")
        .select("*")
        .eq("telegram_id", telegramId)
        .maybeSingle();

      // Jika pesan edited datang tapi runner sudah dihapus via tombol /stop, abaikan
      if (isEdited && !existing) {
        return res.status(200).json({ ok: true });
      }

      const isNewSession =
        !existing ||
        existing.lat == null ||
        existing.lng == null ||
        (!isEdited && existing.session_msg_id !== msgId);

      if (isNewSession) {
        const runnerName = existing?.name || defaultName;
        await setSession(supabase, telegramId, "runner", "");
        await supabase.from("track_points").delete().eq("telegram_id", telegramId);

        const { error: upsertErr } = await supabase.from("runners").upsert(
          {
            telegram_id: telegramId,
            name: runnerName,
            bib: existing?.bib || "",
            category: existing?.category || "",
            gender: existing?.gender || "",
            outfit_desc: existing?.outfit_desc || "",
            outfit_photo_id: existing?.outfit_photo_id || "",
            is_met: existing?.is_met || false,
            met_at: existing?.met_at || null,
            lat,
            lng,
            total_distance_m: 0,
            avg_pace_sec: 0,
            started_at: nowIso,
            session_msg_id: msgId,
            is_active: true,
            updated_at: nowIso
          },
          { onConflict: "telegram_id" }
        );

        if (upsertErr) {
          await notifyDbError(chatId, "memulai pelacakan lokasi", upsertErr);
          return res.status(200).json({ ok: true });
        }

        await supabase.from("track_points").insert({
          telegram_id: telegramId,
          lat,
          lng,
          recorded_at: nowIso
        });

        const bibText = existing?.bib ? ` (#${escapeHtml(existing.bib)})` : "";
        if (isLive) {
          await sendMessage(
            chatId,
            [
              `<b>🟢 Pelacakan dimulai untuk ${escapeHtml(runnerName)}${bibText}!</b>`,
              "Posisi, jarak, dan <b>Average Pace</b> kamu otomatis tampil di peta tracking.",
              "",
              "Gunakan tombol di bawah untuk mengubah nama/BIB atau menghentikan pelacakan:"
            ].join("\n"),
            getLiveActiveMenu()
          );
        } else {
          await sendMessage(
            chatId,
            `Titik lokasi diterima untuk <b>${escapeHtml(runnerName)}${bibText}</b>, tetapi ini adalah lokasi diam (bukan Live Location).\n\nAgar bergerak otomatis saat berlari, pilih <b>Share My Live Location</b>.`,
            getLiveActiveMenu()
          );
        }

        return res.status(200).json({ ok: true });
      }

      // Update Live Location berjalan
      const distM = haversineMeters(existing.lat, existing.lng, lat, lng);
      const prevUpdatedMs = existing.updated_at
        ? new Date(existing.updated_at).getTime()
        : nowMs - 15000;
      const dtSec = Math.max(1, (nowMs - prevUpdatedMs) / 1000);
      const speedMps = distM / dtSec;

      let totalDistM = Number(existing.total_distance_m || 0);
      let nextLat = existing.lat;
      let nextLng = existing.lng;

      const isValidMove = distM >= 5 && speedMps <= 40;
      if (isValidMove) {
        totalDistM += distM;
        nextLat = lat;
        nextLng = lng;

        await supabase.from("track_points").insert({
          telegram_id: telegramId,
          lat,
          lng,
          recorded_at: nowIso
        });
      }

      const startedMs = existing.started_at
        ? new Date(existing.started_at).getTime()
        : nowMs;
      const elapsedSec = Math.max(1, (nowMs - startedMs) / 1000);
      const avgPaceSec = totalDistM >= 50 ? elapsedSec / (totalDistM / 1000) : 0;

      await supabase
        .from("runners")
        .update({
          lat: nextLat,
          lng: nextLng,
          total_distance_m: totalDistM,
          avg_pace_sec: avgPaceSec,
          is_active: true,
          updated_at: nowIso
        })
        .eq("telegram_id", telegramId);

      return res.status(200).json({ ok: true });
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("Webhook error:", err);
    return res.status(200).json({ ok: false });
  }
}
