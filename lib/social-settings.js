export const DEFAULT_SOCIAL_LINKS = {
  wa_number: "6285159121533",
  wa_label: "CP WhatsApp",
  wa_general_text: "Halo kak @wans_visual, mau tanya info dokumentasi lari ya 🙌",
  wa_order_template: "Halo kak mau order foto/video dengan kode : *{CODE}* - {EVENT}",
  ig_url: "https://instagram.com/wans_visual",
  ig_label: "Instagram",
  fotoyu_url: "https://www.fotoyu.com/wans_visual",
  fotoyu_label: "FotoYu"
};

function cleanWaNumber(raw) {
  let digits = String(raw || "").replace(/[^0-9]/g, "").trim();
  if (!digits) return "";
  if (digits.startsWith("0")) {
    digits = "62" + digits.slice(1);
  }
  return digits.slice(0, 18);
}

function cleanHttpUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^https?:\/\/\S+/i.test(s)) return s.slice(0, 300);
  if (/^[a-z0-9.-]+\.[a-z]{2,}(\/\S*)?$/i.test(s)) {
    return `https://${s}`.slice(0, 300);
  }
  return "";
}

export function sanitizeSocialLinks(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const hasKey = (k, alt) => src[k] !== undefined || (alt && src[alt] !== undefined);
  const pick = (k, alt, fallback) => {
    if (src[k] !== undefined) return src[k];
    if (alt && src[alt] !== undefined) return src[alt];
    return fallback;
  };

  const waRaw = pick("wa_number", "WA_NUMBER", DEFAULT_SOCIAL_LINKS.wa_number);
  const waLabelRaw = pick("wa_label", "WA_LABEL", DEFAULT_SOCIAL_LINKS.wa_label);
  const waGenRaw = pick("wa_general_text", "WA_GENERAL_TEXT", DEFAULT_SOCIAL_LINKS.wa_general_text);
  const waOrderRaw = pick("wa_order_template", "WA_ORDER_TEMPLATE", DEFAULT_SOCIAL_LINKS.wa_order_template);
  const igUrlRaw = pick("ig_url", "IG_URL", DEFAULT_SOCIAL_LINKS.ig_url);
  const igLabelRaw = pick("ig_label", "IG_LABEL", DEFAULT_SOCIAL_LINKS.ig_label);
  const fyUrlRaw = pick("fotoyu_url", "FOTOYU_URL", DEFAULT_SOCIAL_LINKS.fotoyu_url);
  const fyLabelRaw = pick("fotoyu_label", "FOTOYU_LABEL", DEFAULT_SOCIAL_LINKS.fotoyu_label);

  return {
    wa_number: hasKey("wa_number", "WA_NUMBER") ? cleanWaNumber(waRaw) : DEFAULT_SOCIAL_LINKS.wa_number,
    wa_label: String(waLabelRaw || DEFAULT_SOCIAL_LINKS.wa_label).trim().slice(0, 32) || "CP WhatsApp",
    wa_general_text: String(waGenRaw || "").trim().slice(0, 220),
    wa_order_template:
      String(waOrderRaw || DEFAULT_SOCIAL_LINKS.wa_order_template)
        .replace(/\r?\n?\s*catatan(?:\s+tambahan)?\s*:\s*_?example[^\n]*_?/gi, "")
        .trim()
        .slice(0, 320) || DEFAULT_SOCIAL_LINKS.wa_order_template,
    ig_url: hasKey("ig_url", "IG_URL") ? cleanHttpUrl(igUrlRaw) : DEFAULT_SOCIAL_LINKS.ig_url,
    ig_label: String(igLabelRaw || DEFAULT_SOCIAL_LINKS.ig_label).trim().slice(0, 32) || "Instagram",
    fotoyu_url: hasKey("fotoyu_url", "FOTOYU_URL") ? cleanHttpUrl(fyUrlRaw) : DEFAULT_SOCIAL_LINKS.fotoyu_url,
    fotoyu_label: String(fyLabelRaw || DEFAULT_SOCIAL_LINKS.fotoyu_label).trim().slice(0, 32) || "FotoYu"
  };
}

export async function getSocialLinks(supabase) {
  if (!supabase) return { ...DEFAULT_SOCIAL_LINKS };
  try {
    const { data, error } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", "social_links")
      .maybeSingle();

    if (error || !data?.value || typeof data.value !== "object") {
      return { ...DEFAULT_SOCIAL_LINKS };
    }
    return sanitizeSocialLinks(data.value);
  } catch {
    return { ...DEFAULT_SOCIAL_LINKS };
  }
}

export async function saveSocialLinks(supabase, rawInput) {
  const clean = sanitizeSocialLinks(rawInput);
  const { data, error } = await supabase
    .from("app_settings")
    .upsert(
      {
        key: "social_links",
        value: clean,
        updated_at: new Date().toISOString()
      },
      { onConflict: "key" }
    )
    .select()
    .maybeSingle();

  if (error) {
    throw new Error(
      `Gagal menyimpan pengaturan sosial/CP (${error.message}). Pastikan SQL tabel app_settings v11.2 sudah dijalankan di Supabase.`
    );
  }
  return data?.value ? sanitizeSocialLinks(data.value) : clean;
}

export function buildTelegramSocialRows(social) {
  const s = sanitizeSocialLinks(social);
  const btns = [];

  if (s.ig_url) {
    btns.push({ text: `📷 ${s.ig_label}`, url: s.ig_url });
  }
  if (s.fotoyu_url) {
    btns.push({ text: `🖼️ ${s.fotoyu_label}`, url: s.fotoyu_url });
  }
  if (s.wa_number) {
    const waUrl = s.wa_general_text
      ? `https://wa.me/${s.wa_number}?text=${encodeURIComponent(s.wa_general_text)}`
      : `https://wa.me/${s.wa_number}`;
    btns.push({ text: `💬 ${s.wa_label}`, url: waUrl });
  }

  if (btns.length === 0) return [];
  if (btns.length <= 2) return [btns];
  return [btns.slice(0, 2), btns.slice(2)];
}
