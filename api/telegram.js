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

function parseCoordsAndLabel(input) {
  const cleaned = String(input || "").trim();
  const m = cleaned.match(
    /^(-?\d{1,2}\.\d+)\s*[,\s]\s*(-?\d{1,3}\.\d+)(?:[\s|,\-]+([\s\S]*))?$/
  );
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  const label = (m[3] || "").trim().slice(0, 60);
  return { lat, lng, label };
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

  // Fallback jika user pakai format "Nama #BIB Kategori"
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
      [{ text: "👕 Update Ciri Outfit & Foto", callback_data: "vg_set_outfit" }],
      [{ text: "👁️ Cek Info Videografer", callback_data: "view_videographer" }],
      [{ text: "🏃 Kembali ke Menu Pelari", callback_data: "menu_runner" }]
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
    `Pelari ${String(from?.id || "").slice(-4)}`
  );
}

async function ensureRunnerRow(supabase, telegramId, defaultName) {
  const { data: existing } = await supabase
    .from("runners")
    .select("*")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  if (existing) return existing;

  const { data: inserted } = await supabase
    .from("runners")
    .insert({
      telegram_id: telegramId,
      name: defaultName,
      is_active: false,
      updated_at: new Date().toISOString()
    })
    .select()
    .maybeSingle();

  return inserted || { telegram_id: telegramId, name: defaultName };
}

async function ensureVideographerRow(supabase, telegramId, defaultName) {
  const { data: existing } = await supabase
    .from("videographers")
    .select("*")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  if (existing) return existing;

  const { data: inserted } = await supabase
    .from("videographers")
    .insert({
      telegram_id: telegramId,
      name: defaultName,
      updated_at: new Date().toISOString()
    })
    .select()
    .maybeSingle();

  return inserted || { telegram_id: telegramId, name: defaultName };
}

async function clearOtherState(supabase, telegramId, keepRole) {
  if (keepRole === "runner") {
    await supabase.from("videographers").update({ bot_state: "" }).eq("telegram_id", telegramId);
  } else if (keepRole === "videographer") {
    await supabase.from("runners").update({ bot_state: "" }).eq("telegram_id", telegramId);
  }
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
    "Silakan lengkapi profil agar tim videografer <b>@wans_visual</b> mudah mengenalimu di rute, lalu aktifkan Live Location.",
    ...(profileLines.length ? ["", "<b>Data kamu saat ini:</b>", ...profileLines] : []),
    "",
    "Pilih tombol di bawah ini:"
  ].join("\n");

  await sendMessage(chatId, text, getRunnerMainMenu());
}

async function sendVideographerWelcome(supabase, chatId, vg) {
  const { data: spots } = await supabase
    .from("videographer_spots")
    .select("*")
    .eq("telegram_id", vg.telegram_id)
    .order("id", { ascending: true });

  const spotCount = spots?.length || 0;
  const text = [
    "<b>🎥 Menu Khusus Videografer</b>",
    "",
    `• <b>Nama:</b> ${escapeHtml(vg.name)}`,
    `• <b>Ciri Outfit:</b> ${escapeHtml(vg.outfit_desc || "Belum diisi")}`,
    `• <b>Foto Outfit:</b> ${vg.outfit_photo_id ? "✅ Sudah terunggah" : "Belum ada"}`,
    `• <b>Titik Stay Aktif:</b> ${spotCount} lokasi`,
    "",
    "Gunakan tombol di bawah atau ketik <code>/stay lat, lng Nama Spot</code> untuk menambah titik stay:"
  ].join("\n");

  await sendMessage(chatId, text, getVideographerMenu());
}

async function sendVideographerInfoToUser(supabase, chatId) {
  const [{ data: vgs }, { data: spots }] = await Promise.all([
    supabase.from("videographers").select("*").order("updated_at", { ascending: false }),
    supabase.from("videographer_spots").select("*").order("id", { ascending: true })
  ]);

  if ((!vgs || vgs.length === 0) && (!spots || spots.length === 0)) {
    await sendMessage(
      chatId,
      "ℹ️ Info posisi dan ciri-ciri videografer belum ditambahkan. Silakan cek kembali sebentar lagi ya!",
      getRunnerMainMenu()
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

  await sendMessage(chatId, "Ada lagi yang ingin diatur?", getRunnerMainMenu());
}

async function handleStopTracking(supabase, telegramId, chatId, callbackQueryId = null) {
  const { data: existing } = await supabase
    .from("runners")
    .select("name, bib, total_distance_m, avg_pace_sec")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  if (existing) {
    await supabase
      .from("runners")
      .update({
        is_active: false,
        bot_state: "",
        updated_at: new Date().toISOString()
      })
      .eq("telegram_id", telegramId);
  }

  // Popup alert interaktif di layar Telegram saat tombol dipencet
  if (callbackQueryId) {
    await answerCallback(
      callbackQueryId,
      "🎉 Terima kasih sudah berlari! Standby menunggu preview foto/video yang linknya akan dishare di Google Foto & pantau info di IG @wans_visual.",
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
    "Terima kasih sudah berpartisipasi! 🙌",
    "Silakan <b>standby menunggu preview foto/video</b> yang linknya akan dibagikan melalui <b>Google Foto</b>, dan terus pantau informasi terbaru di Instagram <b>@wans_visual</b>.",
    "",
    "🔒 <i>Demi privasi, jangan lupa tekan tombol <b>Stop Sharing</b> pada pesan Live Location kamu di Telegram ya.</i>"
  ];

  await sendMessage(chatId, thankYouLines.join("\n"), {
    inline_keyboard: [
      [{ text: "📷 Buka Instagram @wans_visual", url: "https://instagram.com/wans_visual" }],
      [{ text: "🏠 Menu Utama", callback_data: "menu_runner" }]
    ]
  });
}

async function addVideographerSpot(supabase, telegramId, defaultName, chatId, lat, lng, customLabel) {
  await ensureVideographerRow(supabase, telegramId, defaultName);

  const { data: existingSpots } = await supabase
    .from("videographer_spots")
    .select("id")
    .eq("telegram_id", telegramId);

  const nextNum = (existingSpots?.length || 0) + 1;
  const label = customLabel || `Titik Stay #${nextNum}`;

  const { error } = await supabase.from("videographer_spots").insert({
    telegram_id: telegramId,
    label,
    lat,
    lng
  });

  await supabase
    .from("videographers")
    .update({ bot_state: "", updated_at: new Date().toISOString() })
    .eq("telegram_id", telegramId);

  if (error) {
    console.error("Insert spot error:", error);
    await sendMessage(chatId, "❌ Gagal menyimpan titik stay. Coba lagi ya.");
    return;
  }

  const mapsUrl = `https://www.google.com/maps?q=${lat},${lng}`;
  await sendMessage(
    chatId,
    [
      `✅ <b>Titik Stay Berhasil Ditambahkan!</b>`,
      `• <b>Nama Spot:</b> ${escapeHtml(label)}`,
      `• <b>Koordinat:</b> <code>${lat.toFixed(6)}, ${lng.toFixed(6)}</code>`,
      `• <a href="${mapsUrl}">Cek di Google Maps</a>`,
      "",
      `Total titik stay kamu sekarang: <b>${nextNum} lokasi</b>. Kamu bisa menambah titik lagi kapan saja.`
    ].join("\n"),
    getVideographerMenu()
  );
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      status: "OK",
      message: "Webhook Telegram Wans Run Tracker v2 aktif."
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

      if (data === "runner_stop") {
        await handleStopTracking(supabase, telegramId, chatId, cb.id);
        return res.status(200).json({ ok: true });
      }

      if (data === "menu_runner") {
        await answerCallback(cb.id);
        await clearOtherState(supabase, telegramId, "runner");
        const { data: runner } = await supabase
          .from("runners")
          .select("*")
          .eq("telegram_id", telegramId)
          .maybeSingle();
        if (runner) {
          await supabase.from("runners").update({ bot_state: "" }).eq("telegram_id", telegramId);
        }
        await sendRunnerWelcome(chatId, runner);
        return res.status(200).json({ ok: true });
      }

      if (data === "menu_videografer") {
        await answerCallback(cb.id);
        await clearOtherState(supabase, telegramId, "videographer");
        const vg = await ensureVideographerRow(supabase, telegramId, defaultName);
        await supabase.from("videographers").update({ bot_state: "" }).eq("telegram_id", telegramId);
        await sendVideographerWelcome(supabase, chatId, vg);
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_set_profile") {
        await answerCallback(cb.id);
        await clearOtherState(supabase, telegramId, "runner");
        await ensureRunnerRow(supabase, telegramId, defaultName);
        await supabase
          .from("runners")
          .update({ bot_state: "awaiting_profile" })
          .eq("telegram_id", telegramId);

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
            "• <code>Wahyu Rismawan | 1042</code> (jika tanpa kategori)"
          ].join("\n"),
          {
            inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_runner" }]]
          }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_set_outfit") {
        await answerCallback(cb.id);
        await clearOtherState(supabase, telegramId, "runner");
        await ensureRunnerRow(supabase, telegramId, defaultName);
        await supabase
          .from("runners")
          .update({ bot_state: "awaiting_outfit" })
          .eq("telegram_id", telegramId);

        await sendMessage(
          chatId,
          [
            "<b>👕 Foto Outfit, Ciri-ciri & Gender</b>",
            "",
            "1️⃣ Pilih <b>Gender</b> lewat tombol di bawah.",
            "2️⃣ Kirim <b>Foto Outfit</b> kamu (bisa sekalian tulis ciri-ciri outfit di caption foto), <i>atau</i> langsung ketik ciri-ciri outfit kamu di chat ini.",
            "",
            "<i>Contoh ciri outfit: Jersey navy, celana hitam, sepatu hijau neon, topi putih</i>"
          ].join("\n"),
          getGenderKeyboard()
        );
        return res.status(200).json({ ok: true });
      }

      if (data.startsWith("runner_gender_")) {
        const gender = data.replace("runner_gender_", "");
        await ensureRunnerRow(supabase, telegramId, defaultName);
        await supabase
          .from("runners")
          .update({ gender, bot_state: "awaiting_outfit" })
          .eq("telegram_id", telegramId);

        await answerCallback(cb.id, `✅ Gender disimpan: ${gender}`);
        await sendMessage(
          chatId,
          `✅ Gender diatur ke <b>${escapeHtml(gender)}</b>.\n\nSekarang silakan kirim <b>Foto Outfit</b> (boleh pakai caption) atau ketik <b>ciri-ciri outfit</b> kamu. Jika sudah cukup, tekan tombol selesai.`,
          {
            inline_keyboard: [[{ text: "✅ Selesai & Kembali ke Menu", callback_data: "menu_runner" }]]
          }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "runner_live_guide") {
        await answerCallback(cb.id);
        await sendMessage(
          chatId,
          [
            "<b>📍 Cara Mengaktifkan Live Location</b>",
            "",
            "1. Tekan ikon <b>klip 📎</b> (lampiran) di kolom chat bawah",
            "2. Pilih menu <b>Location</b>",
            "3. Pilih <b>Share My Live Location</b> <i>(jangan pilih Send My Current Location)</i>",
            "4. Pilih durasi lari (misal <b>1 jam</b> atau <b>8 jam</b>), lalu tekan <b>Share</b>",
            "",
            "Begitu dikirim, posisi kamu, garis rute, dan <b>Average Pace</b> akan langsung tampil di peta tracking!"
          ].join("\n"),
          getRunnerMainMenu()
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "view_videographer") {
        await answerCallback(cb.id);
        await sendVideographerInfoToUser(supabase, chatId);
        return res.status(200).json({ ok: true });
      }

      // --- Callback khusus Videografer ---
      if (data === "vg_add_spot") {
        await answerCallback(cb.id);
        await clearOtherState(supabase, telegramId, "videographer");
        await ensureVideographerRow(supabase, telegramId, defaultName);
        await supabase
          .from("videographers")
          .update({ bot_state: "awaiting_stay" })
          .eq("telegram_id", telegramId);

        await sendMessage(
          chatId,
          [
            "<b>📍 Tambah Titik Stay Videografer</b>",
            "Kamu bisa menambahkan lebih dari 1 titik stay. Pilih cara paling gampang:",
            "",
            "1. Ketik perintah <code>/stay koordinat nama_spot</code>",
            "   Contoh: <code>/stay -6.2088, 106.8456 KM 5 Bundaran HI</code>",
            "2. Atau langsung kirim koordinat: <code>-6.2088, 106.8456 Spot Finish</code>",
            "3. Atau kirim <b>Location Pin</b> langsung dari Telegram (📎 → Location → Send Selected Location)"
          ].join("\n"),
          {
            inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_videografer" }]]
          }
        );
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_list_spots") {
        await answerCallback(cb.id);
        const { data: spots } = await supabase
          .from("videographer_spots")
          .select("*")
          .eq("telegram_id", telegramId)
          .order("id", { ascending: true });

        if (!spots || spots.length === 0) {
          await sendMessage(
            chatId,
            "Belum ada titik stay yang tersimpan.",
            getVideographerMenu()
          );
          return res.status(200).json({ ok: true });
        }

        const lines = ["<b>📋 Daftar Titik Stay Kamu:</b>", ""];
        const keyboard = [];
        spots.forEach((sp, idx) => {
          lines.push(`${idx + 1}. <b>${escapeHtml(sp.label)}</b> (<code>${sp.lat.toFixed(5)}, ${sp.lng.toFixed(5)}</code>)`);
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
        await answerCallback(cb.id, "🗑️ Titik stay dihapus.");
        const vg = await ensureVideographerRow(supabase, telegramId, defaultName);
        await sendVideographerWelcome(supabase, chatId, vg);
        return res.status(200).json({ ok: true });
      }

      if (data === "vg_set_outfit") {
        await answerCallback(cb.id);
        await clearOtherState(supabase, telegramId, "videographer");
        await ensureVideographerRow(supabase, telegramId, defaultName);
        await supabase
          .from("videographers")
          .update({ bot_state: "awaiting_vg_outfit" })
          .eq("telegram_id", telegramId);

        await sendMessage(
          chatId,
          [
            "<b>👕 Update Ciri Outfit & Foto Videografer</b>",
            "",
            "Kirim <b>Foto Outfit</b> kamu (boleh sekalian isi caption ciri-ciri outfit), <i>atau</i> ketik deskripsi ciri-ciri outfit & gear kamu di chat ini.",
            "",
            "<i>Contoh: Kaos hitam wans_visual, rompi abu, topi krem, kamera Sony + tripod</i>"
          ].join("\n"),
          {
            inline_keyboard: [[{ text: "❌ Batal", callback_data: "menu_videografer" }]]
          }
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

    // Ambil state runner & videographer saat ini
    const [{ data: runnerRow }, { data: vgRow }] = await Promise.all([
      supabase.from("runners").select("*").eq("telegram_id", telegramId).maybeSingle(),
      supabase.from("videographers").select("*").eq("telegram_id", telegramId).maybeSingle()
    ]);

    // -------------------------------------------------------------------------
    // A. PERINTAH SLASH & TEKS (Pesan baru)
    // -------------------------------------------------------------------------
    if (!isEdited && typeof msg.text === "string") {
      const text = msg.text.trim();

      // Menu khusus videografer: /start videografer
      if (/^\/start\s+videografer\b/i.test(text) || /^\/videografer\b/i.test(text)) {
        await clearOtherState(supabase, telegramId, "videographer");
        const vg = await ensureVideographerRow(supabase, telegramId, defaultName);
        await supabase.from("videographers").update({ bot_state: "" }).eq("telegram_id", telegramId);
        await sendVideographerWelcome(supabase, chatId, vg);
        return res.status(200).json({ ok: true });
      }

      // Menu pelari: /start atau /help
      if (/^\/(start|help)\b/i.test(text)) {
        await clearOtherState(supabase, telegramId, "runner");
        if (runnerRow) {
          await supabase.from("runners").update({ bot_state: "" }).eq("telegram_id", telegramId);
        }
        await sendRunnerWelcome(chatId, runnerRow);
        return res.status(200).json({ ok: true });
      }

      // Perintah /stay koordinat [nama spot]
      if (/^\/stay\b/i.test(text)) {
        const arg = text.replace(/^\/stay\s*/i, "").trim();
        const parsed = parseCoordsAndLabel(arg);
        if (!parsed) {
          await sendMessage(
            chatId,
            [
              "⚠️ Format koordinat belum sesuai.",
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
        await handleStopTracking(supabase, telegramId, chatId, null);
        return res.status(200).json({ ok: true });
      }

      // Perintah /nama (tetap didukung sebagai shortcut)
      if (/^\/(nama|setname)\b/i.test(text)) {
        const arg = text.replace(/^\/(nama|setname)\s*/i, "").trim();
        const parsed = parseProfileInput(arg);
        if (!parsed || !parsed.name) {
          await sendMessage(
            chatId,
            "Contoh format:\n<code>/nama Wahyu | 1042 | 10K</code>"
          );
          return res.status(200).json({ ok: true });
        }

        await ensureRunnerRow(supabase, telegramId, defaultName);
        const updatePayload = {
          name: parsed.name,
          bot_state: "",
          updated_at: new Date().toISOString()
        };
        if (parsed.bib !== null) updatePayload.bib = parsed.bib;
        if (parsed.category !== null) updatePayload.category = parsed.category;

        const { data: updated } = await supabase
          .from("runners")
          .update(updatePayload)
          .eq("telegram_id", telegramId)
          .select()
          .maybeSingle();

        await sendMessage(
          chatId,
          `✅ Profil diperbarui: <b>${escapeHtml(updated?.name || parsed.name)}</b>${updated?.bib ? ` (#${escapeHtml(updated.bib)})` : ""}${updated?.category ? ` · ${escapeHtml(updated.category)}` : ""}.`,
          updated?.is_active ? getLiveActiveMenu() : getRunnerMainMenu()
        );
        return res.status(200).json({ ok: true });
      }

      // Perintah /reset
      if (/^\/reset\b/i.test(text)) {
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

      // --- Tangani balasan teks berdasarkan bot_state ---
      if (vgRow?.bot_state === "awaiting_stay") {
        const parsed = parseCoordsAndLabel(text);
        if (!parsed) {
          await sendMessage(
            chatId,
            "⚠️ Koordinat tidak terbaca. Kirim format seperti <code>-6.2088, 106.8456 Spot KM 5</code> atau kirim Location Pin langsung."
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

      if (vgRow?.bot_state === "awaiting_vg_outfit") {
        await supabase
          .from("videographers")
          .update({
            outfit_desc: text.slice(0, 300),
            bot_state: "",
            updated_at: new Date().toISOString()
          })
          .eq("telegram_id", telegramId);

        const { data: updatedVg } = await supabase
          .from("videographers")
          .select("*")
          .eq("telegram_id", telegramId)
          .maybeSingle();

        await sendMessage(
          chatId,
          `✅ Ciri outfit videografer disimpan:\n<i>"${escapeHtml(text.slice(0, 300))}"</i>\n\nKamu juga bisa kirim foto outfit kapan saja lewat tombol Update Outfit.`,
          getVideographerMenu()
        );
        return res.status(200).json({ ok: true });
      }

      if (runnerRow?.bot_state === "awaiting_profile") {
        const parsed = parseProfileInput(text);
        if (!parsed || !parsed.name) {
          await sendMessage(chatId, "Ketik nama kamu dengan format: <code>Nama | No BIB | Kategori</code>");
          return res.status(200).json({ ok: true });
        }

        const updatePayload = {
          name: parsed.name,
          bot_state: "",
          updated_at: new Date().toISOString()
        };
        if (parsed.bib !== null) updatePayload.bib = parsed.bib;
        if (parsed.category !== null) updatePayload.category = parsed.category;

        const { data: updated } = await supabase
          .from("runners")
          .update(updatePayload)
          .eq("telegram_id", telegramId)
          .select()
          .maybeSingle();

        const summary = [
          "✅ <b>Data Pelari Disimpan!</b>",
          `• <b>Nama:</b> ${escapeHtml(updated?.name || parsed.name)}`,
          `• <b>No BIB:</b> ${updated?.bib ? `#${escapeHtml(updated.bib)}` : "-"}`,
          `• <b>Kategori:</b> ${escapeHtml(updated?.category || "-")}`
        ].join("\n");

        await sendMessage(
          chatId,
          summary,
          updated?.is_active ? getLiveActiveMenu() : getRunnerMainMenu()
        );
        return res.status(200).json({ ok: true });
      }

      if (runnerRow?.bot_state === "awaiting_outfit") {
        await supabase
          .from("runners")
          .update({
            outfit_desc: text.slice(0, 300),
            bot_state: "",
            updated_at: new Date().toISOString()
          })
          .eq("telegram_id", telegramId);

        await sendMessage(
          chatId,
          `✅ <b>Ciri outfit kamu disimpan:</b>\n<i>"${escapeHtml(text.slice(0, 300))}"</i>`,
          runnerRow.is_active ? getLiveActiveMenu() : getRunnerMainMenu()
        );
        return res.status(200).json({ ok: true });
      }

      // Teks umum tanpa state -> tampilkan menu pelari agar selalu interaktif
      await sendRunnerWelcome(chatId, runnerRow);
      return res.status(200).json({ ok: true });
    }

    // -------------------------------------------------------------------------
    // B. TANGANI FOTO (Outfit Pelari atau Outfit Videografer)
    // -------------------------------------------------------------------------
    if (!isEdited && Array.isArray(msg.photo) && msg.photo.length > 0) {
      const largestPhoto = msg.photo[msg.photo.length - 1];
      const fileId = largestPhoto.file_id;
      const caption = (msg.caption || "").trim().slice(0, 300);

      if (vgRow?.bot_state === "awaiting_vg_outfit") {
        const payload = {
          outfit_photo_id: fileId,
          bot_state: "",
          updated_at: new Date().toISOString()
        };
        if (caption) payload.outfit_desc = caption;

        await supabase
          .from("videographers")
          .update(payload)
          .eq("telegram_id", telegramId);

        await sendMessage(
          chatId,
          `✅ <b>Foto outfit videografer berhasil disimpan!</b>${caption ? `\nCiri outfit: <i>"${escapeHtml(caption)}"</i>` : ""}`,
          getVideographerMenu()
        );
        return res.status(200).json({ ok: true });
      }

      // Default: simpan sebagai foto outfit pelari
      const runner = await ensureRunnerRow(supabase, telegramId, defaultName);
      const payload = {
        outfit_photo_id: fileId,
        bot_state: "",
        updated_at: new Date().toISOString()
      };
      if (caption) payload.outfit_desc = caption;

      await supabase
        .from("runners")
        .update(payload)
        .eq("telegram_id", telegramId);

      await sendMessage(
        chatId,
        `✅ <b>Foto outfit kamu berhasil diunggah!</b>${caption ? `\nCiri outfit: <i>"${escapeHtml(caption)}"</i>` : "\nKamu juga bisa mengetik ciri outfit lewat tombol Outfit jika ingin menambahkan keterangan."}`,
        runner.is_active ? getLiveActiveMenu() : getRunnerMainMenu()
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

      // Jika videografer sedang menunggu titik stay dan mengirim Location Pin biasa
      if (!isEdited && !isLive && vgRow?.bot_state === "awaiting_stay") {
        await addVideographerSpot(supabase, telegramId, defaultName, chatId, lat, lng, "");
        return res.status(200).json({ ok: true });
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const existing = runnerRow;
      const isNewSession =
        !existing ||
        existing.lat == null ||
        existing.lng == null ||
        (!isEdited && existing.session_msg_id !== msgId);

      if (isNewSession) {
        const runnerName = existing?.name || defaultName;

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
            bot_state: "",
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
          console.error("Upsert runner error:", upsertErr);
        } else {
          await supabase.from("track_points").insert({
            telegram_id: telegramId,
            lat,
            lng,
            recorded_at: nowIso
          });
        }

        const bibText = existing?.bib ? ` (#${escapeHtml(existing.bib)})` : "";
        if (isLive) {
          await sendMessage(
            chatId,
            [
              `<b>🟢 Pelacakan dimulai untuk ${escapeHtml(runnerName)}${bibText}!</b>`,
              "Posisi, jarak, dan <b>Average Pace</b> kamu otomatis tampil di peta tracking.",
              "",
              "Gunakan tombol di bawah jika ingin mengubah nama/BIB atau menghentikan pelacakan:"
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

      // Update Live Location berjalan (edited_message)
      const distM = haversineMeters(existing.lat, existing.lng, lat, lng);
      const prevUpdatedMs = existing.updated_at
        ? new Date(existing.updated_at).getTime()
        : nowMs - 15000;
      const dtSec = Math.max(1, (nowMs - prevUpdatedMs) / 1000);
      const speedMps = distM / dtSec;

      let totalDistM = Number(existing.total_distance_m || 0);
      let nextLat = existing.lat;
      let nextLng = existing.lng;

      // Filter GPS drift (< 5 meter diabaikan) & lompatan tak wajar (> 40 m/s)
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
