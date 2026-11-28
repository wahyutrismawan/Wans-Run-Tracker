import { generateRunOverlayPng } from "../lib/overlay-gen.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const {
      name = "WAHYU RISMAWAN",
      bib = "1042",
      comm = "SOLO RUNNERS",
      dist = "10.00",
      time = "00:54:12",
      pace = "5:25 /KM"
    } = req.query || {};

    const pngBuffer = await generateRunOverlayPng({
      name: String(name),
      bib: String(bib),
      community: String(comm),
      distanceKm: String(dist),
      movingTime: String(time),
      avgPace: String(pace)
    });

    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.status(200).send(pngBuffer);
  } catch (err) {
    console.error("Overlay endpoint error:", err);
    return res.status(500).json({ error: "Gagal membuat overlay PNG.", detail: err?.message });
  }
}
