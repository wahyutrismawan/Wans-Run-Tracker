let cachedBotUsername = null;
let lastBotCheckMs = 0;

async function getBotUsername() {
  if (process.env.TELEGRAM_BOT_USERNAME) {
    return process.env.TELEGRAM_BOT_USERNAME.replace(/^@/, "").trim();
  }
  if (cachedBotUsername && Date.now() - lastBotCheckMs < 3600000) {
    return cachedBotUsername;
  }
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const resp = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      signal: controller.signal
    });
    clearTimeout(timer);
    const json = await resp.json();
    if (json?.ok && json?.result?.username) {
      cachedBotUsername = String(json.result.username).trim();
      lastBotCheckMs = Date.now();
      return cachedBotUsername;
    }
  } catch (err) {
    console.error("getBotUsername error:", err?.message || err);
  }
  return cachedBotUsername;
}

export default async function handler(req, res) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_PUBLISHABLE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return res.status(500).json({
      error: "Environment variables SUPABASE_URL atau SUPABASE_PUBLISHABLE_KEY belum diatur di Vercel."
    });
  }

  const botUsername = await getBotUsername();

  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({
    supabaseUrl,
    supabaseKey,
    botUsername: botUsername || null
  });
}
