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
  if (secs === 60) {
    return `${mins + 1}:00 /km`;
  }
  return `${mins}:${String(secs).padStart(2, "0")} /km`;
}

async function sendTelegramMessage(chatId, text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !chatId) return;

  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML"
      })
    });
  } catch (err) {
    console.error("Gagal mengirim balasan Telegram:", err);
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      status: "OK",
      message: "Webhook Telegram Wans Run Tracker aktif."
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
    if (!update) {
      return res.status(200).json({ ok: true });
    }

    const msg = update.message || update.edited_message;
    const isEdited = Boolean(update.edited_message);

    if (!msg || !msg.from) {
      return res.status(200).json({ ok: true });
    }

    const telegramId = msg.from.id;
    const chatId = msg.chat?.id || telegramId;
    const defaultName =
      [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ").trim() ||
      msg.from.username ||
      `Pelari ${String(telegramId).slice(-4)}`;

    // 1. Tangani perintah teks (hanya pada pesan baru)
    if (!isEdited && typeof msg.text === "string") {
      const text = msg.text.trim();

      if (text.startsWith("/start") || text.startsWith("/help")) {
        await sendTelegramMessage(
          chatId,
          [
            "<b>Selamat datang di Run Tracker!</b>",
            "",
            "<b>Cara mulai pelacakan:</b>",
            "1. Tekan ikon klip (lampiran) di chat ini",
            "2. Pilih <b>Location</b>",
            "3. Pilih <b>Share My Live Location</b> lalu tentukan durasi (misal 1 jam atau 8 jam)",
            "",
            "<b>Perintah tambahan:</b>",
            "• <code>/nama Nama Kamu</code> — ubah nama di peta (contoh: <code>/nama Wahyu #01</code>)",
            "• <code>/reset</code> — ulang hitungan jarak & pace dari nol",
            "• <code>/stop</code> — tandai lari selesai di peta"
          ].join("\n")
        );
        return res.status(200).json({ ok: true });
      }

      if (text.startsWith("/nama") || text.startsWith("/setname")) {
        const newName = text.replace(/^\/(nama|setname)\s*/i, "").trim().slice(0, 40);
        if (!newName) {
          await sendTelegramMessage(
            chatId,
            "Format salah. Contoh penggunaan:\n<code>/nama Budi #12</code>"
          );
          return res.status(200).json({ ok: true });
        }

        const { data: existing } = await supabase
          .from("runners")
          .select("telegram_id")
          .eq("telegram_id", telegramId)
          .maybeSingle();

        if (!existing) {
          await sendTelegramMessage(
            chatId,
            "Kirim <b>Share Live Location</b> terlebih dahulu sekali, setelah itu kamu bisa mengubah nama dengan <code>/nama</code>."
          );
          return res.status(200).json({ ok: true });
        }

        await supabase
          .from("runners")
          .update({ name: newName })
          .eq("telegram_id", telegramId);

        await sendTelegramMessage(
          chatId,
          `Nama tampilan di peta diubah menjadi <b>${newName}</b>.`
        );
        return res.status(200).json({ ok: true });
      }

      if (text.startsWith("/stop")) {
        const { data: existing } = await supabase
          .from("runners")
          .select("total_distance_m, avg_pace_sec")
          .eq("telegram_id", telegramId)
          .maybeSingle();

        if (existing) {
          await supabase
            .from("runners")
            .update({
              is_active: false,
              updated_at: new Date().toISOString()
            })
            .eq("telegram_id", telegramId);

          const km = ((existing.total_distance_m || 0) / 1000).toFixed(2);
          const pace = formatPace(existing.avg_pace_sec);
          await sendTelegramMessage(
            chatId,
            [
              "<b>Pelacakan dihentikan.</b>",
              `Jarak tercatat: <b>${km} km</b>`,
              `Average Pace: <b>${pace}</b>`,
              "",
              "Jangan lupa tekan <b>Stop Sharing</b> pada pesan Live Location di Telegram demi privasi."
            ].join("\n")
          );
        } else {
          await sendTelegramMessage(chatId, "Belum ada sesi lari yang tercatat.");
        }
        return res.status(200).json({ ok: true });
      }

      if (text.startsWith("/reset")) {
        const { data: existing } = await supabase
          .from("runners")
          .select("lat, lng")
          .eq("telegram_id", telegramId)
          .maybeSingle();

        if (existing) {
          const nowIso = new Date().toISOString();
          await supabase.from("track_points").delete().eq("telegram_id", telegramId);
          await supabase
            .from("runners")
            .update({
              total_distance_m: 0,
              avg_pace_sec: 0,
              started_at: nowIso,
              is_active: true,
              updated_at: nowIso
            })
            .eq("telegram_id", telegramId);

          await supabase.from("track_points").insert({
            telegram_id: telegramId,
            lat: existing.lat,
            lng: existing.lng,
            recorded_at: nowIso
          });

          await sendTelegramMessage(
            chatId,
            "Jarak, rute, dan hitungan <b>Average Pace</b> sudah direset ke 0. Selamat berlari!"
          );
        } else {
          await sendTelegramMessage(
            chatId,
            "Belum ada sesi aktif. Kirim <b>Share Live Location</b> untuk memulai."
          );
        }
        return res.status(200).json({ ok: true });
      }
    }

    // 2. Tangani pesan lokasi & update Live Location
    if (msg.location) {
      const lat = msg.location.latitude;
      const lng = msg.location.longitude;
      const msgId = msg.message_id;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const { data: existing } = await supabase
        .from("runners")
        .select("*")
        .eq("telegram_id", telegramId)
        .maybeSingle();

      const isNewSession =
        !existing || (!isEdited && existing.session_msg_id !== msgId);

      if (isNewSession) {
        const runnerName = existing?.name || defaultName;

        // Bersihkan jejak rute sesi lama agar garis peta dimulai baru
        await supabase.from("track_points").delete().eq("telegram_id", telegramId);

        const { error: upsertErr } = await supabase.from("runners").upsert(
          {
            telegram_id: telegramId,
            name: runnerName,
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

        const isLive = Boolean(msg.location.live_period);
        if (isLive) {
          await sendTelegramMessage(
            chatId,
            `<b>Pelacakan dimulai untuk ${runnerName}!</b>\nPosisi, jarak, dan average pace akan otomatis tampil di peta.\n\nKetik /stop jika sudah selesai berlari.`
          );
        } else {
          await sendTelegramMessage(
            chatId,
            `Titik lokasi diterima untuk <b>${runnerName}</b>, tetapi ini adalah lokasi diam (bukan Live Location).\n\nAgar bergerak otomatis saat berlari, pilih <b>Share My Live Location</b>.`
          );
        }

        return res.status(200).json({ ok: true });
      }

      // Sesi sedang berjalan (edited_message dari Live Location)
      const distM = haversineMeters(existing.lat, existing.lng, lat, lng);
      const prevUpdatedMs = existing.updated_at
        ? new Date(existing.updated_at).getTime()
        : nowMs - 15000;
      const dtSec = Math.max(1, (nowMs - prevUpdatedMs) / 1000);
      const speedMps = distM / dtSec;

      let totalDistM = Number(existing.total_distance_m || 0);
      let nextLat = existing.lat;
      let nextLng = existing.lng;

      // Filter GPS drift (< 5 meter diabaikan) & filter lompatan sinyal tak wajar (> 40 m/s)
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

      // Hitung average pace setelah minimal menempuh 50 meter agar angka stabil
      const avgPaceSec =
        totalDistM >= 50 ? elapsedSec / (totalDistM / 1000) : 0;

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
