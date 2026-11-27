export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const fileId = typeof req.query?.file_id === "string" ? req.query.file_id.trim() : "";

  if (!token) {
    return res.status(500).json({ error: "TELEGRAM_BOT_TOKEN belum diset." });
  }

  if (!fileId || !/^[A-Za-z0-9_-]{10,200}$/.test(fileId)) {
    return res.status(400).json({ error: "file_id tidak valid." });
  }

  try {
    const metaRes = await fetch(
      `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`
    );
    const metaJson = await metaRes.json();

    if (!metaJson.ok || !metaJson.result?.file_path) {
      return res.status(404).json({ error: "Foto tidak ditemukan di Telegram." });
    }

    const filePath = metaJson.result.file_path;
    const imgRes = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);

    if (!imgRes.ok) {
      return res.status(502).json({ error: "Gagal mengambil foto dari Telegram." });
    }

    const ext = filePath.split(".").pop()?.toLowerCase();
    const contentType =
      ext === "png"
        ? "image/png"
        : ext === "webp"
          ? "image/webp"
          : "image/jpeg";

    const arrayBuffer = await imgRes.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=86400");
    return res.status(200).send(buffer);
  } catch (err) {
    console.error("Photo proxy error:", err);
    return res.status(500).json({ error: "Terjadi kesalahan memuat foto." });
  }
}
