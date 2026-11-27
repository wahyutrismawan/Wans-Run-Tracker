export default function handler(req, res) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_PUBLISHABLE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return res.status(500).json({
      error: "Environment variables SUPABASE_URL atau SUPABASE_PUBLISHABLE_KEY belum diatur di Vercel."
    });
  }

  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({ supabaseUrl, supabaseKey });
}
