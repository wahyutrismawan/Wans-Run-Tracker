import fs from "fs";
import { createRequire } from "module";
import satori from "satori";
import { Resvg } from "@resvg/resvg-js";

const require = createRequire(import.meta.url);
let cachedFonts = null;

async function loadSingleFont(pkgSubpath, cdnUrl) {
  try {
    const resolved = require.resolve(pkgSubpath);
    return fs.readFileSync(resolved);
  } catch {
    const resp = await fetch(cdnUrl);
    if (!resp.ok) throw new Error(`Gagal memuat font ${pkgSubpath}`);
    return Buffer.from(await resp.arrayBuffer());
  }
}

async function loadFonts() {
  if (cachedFonts) return cachedFonts;

  const [light, regular, medium, bold] = await Promise.all([
    loadSingleFont(
      "@fontsource/montserrat/files/montserrat-latin-300-normal.woff",
      "https://cdn.jsdelivr.net/npm/@fontsource/montserrat@5.1.0/files/montserrat-latin-300-normal.woff"
    ),
    loadSingleFont(
      "@fontsource/montserrat/files/montserrat-latin-400-normal.woff",
      "https://cdn.jsdelivr.net/npm/@fontsource/montserrat@5.1.0/files/montserrat-latin-400-normal.woff"
    ),
    loadSingleFont(
      "@fontsource/montserrat/files/montserrat-latin-500-normal.woff",
      "https://cdn.jsdelivr.net/npm/@fontsource/montserrat@5.1.0/files/montserrat-latin-500-normal.woff"
    ),
    loadSingleFont(
      "@fontsource/montserrat/files/montserrat-latin-700-normal.woff",
      "https://cdn.jsdelivr.net/npm/@fontsource/montserrat@5.1.0/files/montserrat-latin-700-normal.woff"
    )
  ]);

  cachedFonts = [
    { name: "Montserrat", data: light, weight: 300, style: "normal" },
    { name: "Montserrat", data: regular, weight: 400, style: "normal" },
    { name: "Montserrat", data: medium, weight: 500, style: "normal" },
    { name: "Montserrat", data: bold, weight: 700, style: "normal" }
  ];

  return cachedFonts;
}

function cleanText(str, fallback = "") {
  const s = String(str || "")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return s || fallback;
}

export function formatSecondsHMS(totalSeconds) {
  const totalSec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function calcActiveElapsedSec(runnerData, endedAt = Date.now()) {
  if (!runnerData?.started_at) return 0;
  const startMs = new Date(runnerData.started_at).getTime();
  const refEndMs =
    runnerData.is_paused && runnerData.paused_at
      ? new Date(runnerData.paused_at).getTime()
      : typeof endedAt === "number"
        ? endedAt
        : new Date(endedAt).getTime();
  const rawSec = Math.max(0, (refEndMs - startMs) / 1000);
  const pausedSec = Math.max(0, Number(runnerData.total_paused_sec || 0));
  return Math.max(0, Math.floor(rawSec - pausedSec));
}

export function formatMovingTime(startedAt, endedAt = Date.now(), totalPausedSec = 0) {
  if (!startedAt) return "00:00:00";
  const startMs = new Date(startedAt).getTime();
  const endMs = typeof endedAt === "number" ? endedAt : new Date(endedAt).getTime();
  const totalSec = Math.max(0, Math.floor((endMs - startMs) / 1000 - (Number(totalPausedSec) || 0)));
  return formatSecondsHMS(totalSec);
}

export function formatOverlayPace(secPerKm) {
  if (!secPerKm || !Number.isFinite(secPerKm) || secPerKm <= 0 || secPerKm > 3600) {
    return "--:-- /KM";
  }
  const mins = Math.floor(secPerKm / 60);
  const secs = Math.round(secPerKm % 60);
  if (secs === 60) return `${mins + 1}:00 /KM`;
  return `${mins}:${String(secs).padStart(2, "0")} /KM`;
}

/**
 * Menghasilkan buffer PNG transparan (alpha channel utuh)
 * Mengikuti tipografi & hierarki ukuran font dari referensi Hydroplus Marathon:
 *  - Nama (Bold Uppercase)
 *  - No BIB - Komunitas (Bold Uppercase)
 *  - Label DISTANCE + Hero Jarak Lari KM (Light 300 ukuran ekstra besar)
 *  - TIME : 00:00:00 & AVG PACE : 0:00 /KM (Regular aligned colon)
 *  - Result by Wans Run Tracker (Footer brand)
 */
export async function generateRunOverlayPng({
  name = "RUNNER",
  bib = "",
  community = "",
  distanceKm = "0.00",
  movingTime = "00:00:00",
  avgPace = "--:-- /KM"
}) {
  const fonts = await loadFonts();

  const safeName = cleanText(name, "RUNNER").toUpperCase().slice(0, 32);
  const safeBib = cleanText(bib, "").replace(/^#/, "").toUpperCase().slice(0, 16);
  const safeComm = cleanText(community, "").toUpperCase().slice(0, 28);

  const subParts = [];
  if (safeBib) subParts.push(`#${safeBib}`);
  if (safeComm) subParts.push(safeComm);
  const subHeader = subParts.length > 0 ? subParts.join(" - ") : "";
  const hasSubHeader = Boolean(subHeader);

  const safeDist = cleanText(distanceKm, "0.00");
  const safeTime = cleanText(movingTime, "00:00:00");
  const safePace = cleanText(avgPace, "--:-- /KM").toUpperCase();

  // Penyesuaian ukuran font dinamis jika nama / sub-header panjang agar tidak terpotong
  const nameFontSize = safeName.length > 22 ? 50 : safeName.length > 15 ? 58 : 64;
  const subFontSize = subHeader.length > 26 ? 42 : subHeader.length > 18 ? 50 : 58;
  const distFontSize = safeDist.length >= 6 ? 148 : 168;

  const shadowStyle = "0px 4px 16px rgba(0, 0, 0, 0.55)";

  const tree = {
    type: "div",
    props: {
      style: {
        width: "1080px",
        height: "1520px",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        backgroundColor: "transparent",
        padding: "130px 96px 120px 96px",
        fontFamily: "Montserrat",
        color: "#FFFFFF"
      },
      children: [
        // Konten Utama Rata Kiri (persis struktur referensi)
        {
          type: "div",
          props: {
            style: {
              display: "flex",
              flexDirection: "column"
            },
            children: [
              // 1. NAMA (Bold Uppercase; otomatis diturunkan saat No BIB & Komunitas kosong)
              {
                type: "div",
                props: {
                  style: {
                    marginTop: hasSubHeader ? "0px" : "68px",
                    fontSize: `${nameFontSize}px`,
                    fontWeight: 700,
                    lineHeight: 1.15,
                    letterSpacing: "0.02em",
                    textShadow: shadowStyle,
                    display: "flex",
                    flexWrap: "wrap"
                  },
                  children: safeName
                }
              },

              // 2. NO BIB - KOMUNITAS (hanya ditampilkan jika minimal salah satunya diisi)
              ...(hasSubHeader
                ? [
                    {
                      type: "div",
                      props: {
                        style: {
                          marginTop: "42px",
                          fontSize: `${subFontSize}px`,
                          fontWeight: 700,
                          lineHeight: 1.15,
                          letterSpacing: "0.02em",
                          textShadow: shadowStyle,
                          display: "flex",
                          flexWrap: "wrap"
                        },
                        children: subHeader
                      }
                    }
                  ]
                : []),

              // 3. Label DISTANCE (Regular Uppercase seperti CHIP TIME)
              {
                type: "div",
                props: {
                  style: {
                    marginTop: hasSubHeader ? "74px" : "76px",
                    fontSize: "42px",
                    fontWeight: 400,
                    letterSpacing: "0.04em",
                    textShadow: shadowStyle,
                    display: "flex"
                  },
                  children: "DISTANCE"
                }
              },

              // 4. HERO JARAK LARI DALAM KM (Light 300 besar seperti 03:57:10)
              {
                type: "div",
                props: {
                  style: {
                    marginTop: "6px",
                    display: "flex",
                    flexDirection: "row",
                    alignItems: "baseline",
                    lineHeight: 1.0
                  },
                  children: [
                    {
                      type: "div",
                      props: {
                        style: {
                          fontSize: `${distFontSize}px`,
                          fontWeight: 300,
                          letterSpacing: "0.02em",
                          textShadow: shadowStyle,
                          display: "flex"
                        },
                        children: safeDist
                      }
                    },
                    {
                      type: "div",
                      props: {
                        style: {
                          marginLeft: "22px",
                          fontSize: "66px",
                          fontWeight: 300,
                          letterSpacing: "0.04em",
                          textShadow: shadowStyle,
                          display: "flex"
                        },
                        children: "KM"
                      }
                    }
                  ]
                }
              },

              // 5 & 6. TIME & AVG PACE (Aligned Colon persis GUN TIME / OVERALL PLACE)
              {
                type: "div",
                props: {
                  style: {
                    marginTop: "46px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "18px"
                  },
                  children: [
                    {
                      type: "div",
                      props: {
                        style: {
                          display: "flex",
                          flexDirection: "row",
                          alignItems: "center",
                          fontSize: "44px",
                          fontWeight: 400,
                          letterSpacing: "0.02em",
                          textShadow: shadowStyle
                        },
                        children: [
                          {
                            type: "div",
                            props: {
                              style: { width: "270px", display: "flex" },
                              children: "TIME"
                            }
                          },
                          {
                            type: "div",
                            props: {
                              style: { width: "34px", display: "flex" },
                              children: ":"
                            }
                          },
                          {
                            type: "div",
                            props: {
                              style: { display: "flex", fontWeight: 400 },
                              children: safeTime
                            }
                          }
                        ]
                      }
                    },
                    {
                      type: "div",
                      props: {
                        style: {
                          display: "flex",
                          flexDirection: "row",
                          alignItems: "center",
                          fontSize: "44px",
                          fontWeight: 400,
                          letterSpacing: "0.02em",
                          textShadow: shadowStyle
                        },
                        children: [
                          {
                            type: "div",
                            props: {
                              style: { width: "270px", display: "flex" },
                              children: "AVG PACE"
                            }
                          },
                          {
                            type: "div",
                            props: {
                              style: { width: "34px", display: "flex" },
                              children: ":"
                            }
                          },
                          {
                            type: "div",
                            props: {
                              style: { display: "flex", fontWeight: 400 },
                              children: safePace
                            }
                          }
                        ]
                      }
                    }
                  ]
                }
              }
            ]
          }
        },

        // 7. FOOTER BRAND SIGNATURE (Result by Wans Run Tracker)
        {
          type: "div",
          props: {
            style: {
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-start"
            },
            children: [
              {
                type: "div",
                props: {
                  style: {
                    width: "140px",
                    height: "5px",
                    backgroundColor: "rgba(255, 255, 255, 0.85)",
                    borderRadius: "999px",
                    marginBottom: "22px"
                  }
                }
              },
              {
                type: "div",
                props: {
                  style: {
                    fontSize: "30px",
                    fontWeight: 500,
                    letterSpacing: "0.14em",
                    color: "rgba(255, 255, 255, 0.9)",
                    textShadow: shadowStyle,
                    display: "flex"
                  },
                  children: "RESULT BY"
                }
              },
              {
                type: "div",
                props: {
                  style: {
                    marginTop: "6px",
                    fontSize: "48px",
                    fontWeight: 700,
                    letterSpacing: "0.04em",
                    textShadow: shadowStyle,
                    display: "flex"
                  },
                  children: "WANS RUN TRACKER"
                }
              }
            ]
          }
        }
      ]
    }
  };

  const svg = await satori(tree, {
    width: 1080,
    height: 1520,
    fonts
  });

  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: 1080 }
  });

  return resvg.render().asPng();
}

/**
 * Unggah langsung buffer PNG transparan sebagai Document ke Telegram
 * (pakai sendDocument agar transparansi alpha channel TIDAK dikompresi jadi background putih/hitam).
 */
export async function sendOverlayPngToTelegram(chatId, runnerData, endedAt = Date.now()) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !chatId || !runnerData) return false;

  try {
    const km = ((Number(runnerData.total_distance_m) || 0) / 1000).toFixed(2);
    const activeSec = calcActiveElapsedSec(runnerData, endedAt);
    const movingTime = formatSecondsHMS(activeSec);
    const distKmNum = (Number(runnerData.total_distance_m) || 0) / 1000;
    const computedPace =
      runnerData.avg_pace_sec > 0
        ? runnerData.avg_pace_sec
        : distKmNum >= 0.05 && activeSec > 0
          ? activeSec / distKmNum
          : 0;
    const avgPace = formatOverlayPace(computedPace);

    const pngBuffer = await generateRunOverlayPng({
      name: runnerData.name || "RUNNER",
      bib: runnerData.bib || "",
      community: runnerData.community || "",
      distanceKm: km,
      movingTime,
      avgPace
    });

    const safeFileSlug = cleanText(runnerData.name, "Runner")
      .replace(/[^A-Za-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 28) || "Runner";

    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append(
      "caption",
      "🎨 <b>Overlay Hasil Lari (PNG Transparan)</b>\nLangsung simpan & tempel ke foto atau video kamu di CapCut / IG Story tanpa perlu hapus background!"
    );
    form.append("parse_mode", "HTML");
    form.append(
      "document",
      new Blob([pngBuffer], { type: "image/png" }),
      `WansRunTracker_Overlay_${safeFileSlug}.png`
    );

    const resp = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
      method: "POST",
      body: form
    });
    const json = await resp.json().catch(() => null);
    if (!json?.ok) {
      console.error("sendDocument overlay failed:", json);
      return false;
    }
    return true;
  } catch (err) {
    console.error("sendOverlayPngToTelegram error:", err);
    return false;
  }
}
