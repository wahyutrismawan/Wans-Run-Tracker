import { createClient } from "@supabase/supabase-js";
import { isValidLatLng, resolveCoordsAndLabel } from "./_gmaps.js";

function formatKmPrefix(rawKm) {
  const s = String(rawKm || "").trim();
  if (!s) return "";
  if (/^km\b/i.test(s)) {
    return s.replace(/^km\s*/i, "KM ").trim().slice(0, 20);
  }
  if (/^\d+([.,]\d+)?$/.test(s)) {
    return `KM ${s.replace(",", ".")}`;
  }
  return s.slice(0, 20);
}

function buildSpotLabel(kmRaw, placeRaw, autoLabel, fallbackLabel) {
  const kmPart = formatKmPrefix(kmRaw);
  const placePart = String(placeRaw || "").trim().slice(0, 50);

  let finalLabel = "";
  if (kmPart && placePart) {
    finalLabel = `${kmPart} · ${placePart}`;
  } else if (kmPart) {
    finalLabel = autoLabel ? `${kmPart} · ${autoLabel}` : kmPart;
  } else if (placePart) {
    finalLabel = placePart;
  } else if (autoLabel) {
    finalLabel = autoLabel;
  } else {
    finalLabel = fallbackLabel;
  }
  return finalLabel.slice(0, 68);
}

export default async function handler(req, res) {
  if (req.method !== "POST" && req.method !== "DELETE" && req.method !== "PUT") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseSecretKey) {
    return res.status(500).json({
      error: "Konfigurasi SUPABASE_URL / SUPABASE_SECRET_KEY belum lengkap di Vercel."
    });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const token = typeof body?.token === "string" ? body.token.trim() : "";

    if (!token) {
      return res.status(401).json({ error: "Akses ditolak. Silakan login videografer terlebih dahulu." });
    }

    const supabase = createClient(supabaseUrl, supabaseSecretKey, {
      auth: { persistSession: false }
    });

    const { data: authRow, error: authErr } = await supabase
      .from("videographer_auth")
      .select("telegram_id")
      .eq("access_token", token)
      .maybeSingle();

    if (authErr || !authRow) {
      return res.status(401).json({ error: "Sesi videografer tidak valid. Silakan login ulang." });
    }

    const vgId = authRow.telegram_id;
    const action = req.method === "DELETE" ? "delete" : req.method === "PUT" ? "update" : body?.action || "create";

    // ==================== HAPUS TITIK STAY ====================
    if (action === "delete") {
      const spotId = Number(body?.spot_id);
      if (!spotId || !Number.isFinite(spotId)) {
        return res.status(400).json({ error: "ID titik stay tidak valid." });
      }

      const { data: deleted, error: delErr } = await supabase
        .from("videographer_spots")
        .delete()
        .eq("id", spotId)
        .eq("telegram_id", vgId)
        .select()
        .maybeSingle();

      if (delErr) {
        console.error("Delete vg spot error:", delErr);
        return res.status(500).json({ error: "Gagal menghapus titik stay.", detail: delErr.message });
      }

      if (!deleted) {
        return res.status(404).json({ error: "Titik stay tidak ditemukan atau bukan milik akun kamu." });
      }

      return res.status(200).json({ ok: true, deleted_id: deleted.id });
    }

    // ==================== EDIT TITIK STAY ====================
    if (action === "update") {
      const spotId = Number(body?.spot_id);
      if (!spotId || !Number.isFinite(spotId)) {
        return res.status(400).json({ error: "ID titik stay tidak valid." });
      }

      const { data: existingSpot, error: fetchErr } = await supabase
        .from("videographer_spots")
        .select("*")
        .eq("id", spotId)
        .eq("telegram_id", vgId)
        .maybeSingle();

      if (fetchErr || !existingSpot) {
        return res.status(404).json({ error: "Titik stay tidak ditemukan atau bukan milik akun kamu." });
      }

      let lat = body?.lat !== undefined && body?.lat !== null && body?.lat !== "" ? Number(body.lat) : existingSpot.lat;
      let lng = body?.lng !== undefined && body?.lng !== null && body?.lng !== "" ? Number(body.lng) : existingSpot.lng;
      const gmapsInput = typeof body?.gmaps_input === "string" ? body.gmaps_input.trim() : "";
      let autoLabel = "";

      if (gmapsInput) {
        const resolved = await resolveCoordsAndLabel(gmapsInput);
        if (!resolved) {
          return res.status(400).json({
            error: "Link Google Maps atau koordinat tidak terbaca."
          });
        }
        lat = resolved.lat;
        lng = resolved.lng;
        autoLabel = resolved.label || "";
      }

      if (!isValidLatLng(lat, lng)) {
        return res.status(400).json({ error: "Koordinat titik stay tidak valid." });
      }

      const finalLabel = buildSpotLabel(body?.km, body?.place_name, autoLabel, existingSpot.label);

      const { data: updated, error: updErr } = await supabase
        .from("videographer_spots")
        .update({
          label: finalLabel,
          lat,
          lng
        })
        .eq("id", spotId)
        .eq("telegram_id", vgId)
        .select()
        .maybeSingle();

      if (updErr) {
        console.error("Update vg spot error:", updErr);
        return res.status(500).json({ error: "Gagal memperbarui titik stay.", detail: updErr.message });
      }

      return res.status(200).json({ ok: true, spot: updated });
    }

    // ==================== TAMBAH TITIK STAY ====================
    let lat = body?.lat !== undefined && body?.lat !== null && body?.lat !== "" ? Number(body.lat) : NaN;
    let lng = body?.lng !== undefined && body?.lng !== null && body?.lng !== "" ? Number(body.lng) : NaN;
    const gmapsInput = typeof body?.gmaps_input === "string" ? body.gmaps_input.trim() : "";
    let autoLabel = "";

    if (gmapsInput && !isValidLatLng(lat, lng)) {
      const resolved = await resolveCoordsAndLabel(gmapsInput);
      if (!resolved) {
        return res.status(400).json({
          error: "Link Google Maps atau koordinat tidak terbaca. Coba pilih titik langsung di peta atau tempel link Google Maps yang valid."
        });
      }
      lat = resolved.lat;
      lng = resolved.lng;
      autoLabel = resolved.label || "";
    }

    if (!isValidLatLng(lat, lng)) {
      return res.status(400).json({
        error: "Lokasi pin belum dipilih. Pilih titik di peta, gunakan GPS, atau tempel link Google Maps."
      });
    }

    const { data: existingSpots } = await supabase
      .from("videographer_spots")
      .select("id")
      .eq("telegram_id", vgId);
    const nextNum = (existingSpots?.length || 0) + 1;
    const finalLabel = buildSpotLabel(body?.km, body?.place_name, autoLabel, `Titik Stay #${nextNum}`);

    const { data: inserted, error: insErr } = await supabase
      .from("videographer_spots")
      .insert({
        telegram_id: vgId,
        label: finalLabel,
        lat,
        lng
      })
      .select()
      .maybeSingle();

    if (insErr) {
      console.error("Insert vg spot error:", insErr);
      return res.status(500).json({ error: "Gagal menyimpan titik stay.", detail: insErr.message });
    }

    await supabase
      .from("videographers")
      .update({
        profile_completed: true,
        updated_at: new Date().toISOString()
      })
      .eq("telegram_id", vgId);

    return res.status(200).json({ ok: true, spot: inserted });
  } catch (err) {
    console.error("vg-spots error:", err);
    return res.status(500).json({ error: "Terjadi kesalahan server.", detail: err?.message || String(err) });
  }
}
