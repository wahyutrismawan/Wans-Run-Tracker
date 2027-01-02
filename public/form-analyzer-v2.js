// Wans Form Analyzer v2.1 Engine (v17.1)
// Desktop-Parity Tech Skeleton + Laser Scanner Wipe IN/OUT + Simulated Feet
// + Stabilized Floating Status Pill + Animated Recap Form Card + True Animated FFmpeg.wasm Export
(function (global) {
  "use strict";

  const FONT_SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

  const COCO_BONES = [
    [5, 6], [11, 12], [5, 11], [6, 12],
    [5, 7], [7, 9], [6, 8], [8, 10],
    [11, 13], [13, 15], [12, 14], [14, 16]
  ];

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function easeOutCubic(x) {
    const c = clamp(x, 0, 1);
    return 1 - Math.pow(1 - c, 3);
  }

  function smoothstep(x) {
    const c = clamp(x, 0, 1);
    return c * c * (3 - 2 * c);
  }

  // Kurva Ease-In-Out ekspresif (mulai lembut -> melesat dinamis di tengah -> melambat mulus di ujung)
  function easeInOutQuart(x) {
    const t = clamp(x, 0, 1);
    return t < 0.5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) / 2;
  }

  // Turunan kecepatan ternormalisasi (0..1) agar glow & trail laser ikut memanjang saat melesat di tengah
  function easeInOutVelocity(x) {
    const t = clamp(x, 0, 1);
    const d = t < 0.5 ? 32 * t * t * t : 4 * Math.pow(2 - 2 * t, 3);
    return clamp(d / 4, 0, 1);
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function normalizeHex(hex, fallback = "#22d3ee") {
    const raw = String(hex || "").trim();
    if (/^#[0-9a-fA-F]{6}$/.test(raw)) return raw.toLowerCase();
    if (/^#[0-9a-fA-F]{3}$/.test(raw)) {
      return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`.toLowerCase();
    }
    return fallback;
  }

  function hexToRgba(hex, alpha = 1) {
    const h = normalizeHex(hex, "#22d3ee");
    const r = parseInt(h.slice(1, 3), 16);
    const g = parseInt(h.slice(3, 5), 16);
    const b = parseInt(h.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${clamp(alpha, 0, 1).toFixed(3)})`;
  }

  // Port eksak rgb_to_hsv_f32 & hsv_to_rgb_u8 dari desktop lib.rs
  function hexToHsv(hex) {
    const h = normalizeHex(hex, "#22d3ee");
    const r = parseInt(h.slice(1, 3), 16) / 255;
    const g = parseInt(h.slice(3, 5), 16) / 255;
    const b = parseInt(h.slice(5, 7), 16) / 255;
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const d = maxC - minC;
    let hue = 0;
    if (d > 1e-5) {
      if (maxC === r) hue = 60 * (((g - b) / d) % 6);
      else if (maxC === g) hue = 60 * ((b - r) / d + 2);
      else hue = 60 * ((r - g) / d + 4);
      if (hue < 0) hue += 360;
    }
    const sat = maxC > 1e-5 ? d / maxC : 0;
    return [hue, sat, maxC];
  }

  function hsvToHex(hDeg, sIn, vIn) {
    const h = ((hDeg % 360) + 360) % 360;
    const s = clamp(sIn, 0, 1);
    const v = clamp(vIn, 0, 1);
    const c = v * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = v - c;
    let r1 = 0, g1 = 0, b1 = 0;
    if (h < 60) [r1, g1, b1] = [c, x, 0];
    else if (h < 120) [r1, g1, b1] = [x, c, 0];
    else if (h < 180) [r1, g1, b1] = [0, c, x];
    else if (h < 240) [r1, g1, b1] = [0, x, c];
    else if (h < 300) [r1, g1, b1] = [x, 0, c];
    else [r1, g1, b1] = [c, 0, x];
    const toH = (u) => Math.round(clamp((u + m) * 255, 0, 255)).toString(16).padStart(2, "0");
    return `#${toH(r1)}${toH(g1)}${toH(b1)}`;
  }

  function buildLaserPalette(laserHex) {
    const laserCol = normalizeHex(laserHex, "#22d3ee");
    const [lh, ls, lv] = hexToHsv(laserCol);
    const satB = Math.max(0.68, ls);
    const valB = Math.max(0.84, lv);
    return {
      laser: laserCol,
      torso: hsvToHex(lh, clamp(satB * 0.30, 0.15, 0.38), 0.96),
      armR: hsvToHex(lh - 4, clamp(satB * 0.88, 0.60, 0.95), Math.min(1.0, valB * 1.02)),
      armL: hsvToHex(lh + 12, clamp(satB * 0.92, 0.65, 0.98), clamp(valB * 0.46, 0.32, 0.52)),
      hipR: hsvToHex(lh - 16, clamp(satB * 0.78, 0.50, 0.92), Math.min(1.0, valB * 0.96)),
      hipL: hsvToHex(lh + 18, clamp(satB * 0.88, 0.62, 0.96), clamp(valB * 0.44, 0.30, 0.50)),
      legR: hsvToHex(lh + 14, clamp(satB * 0.86, 0.58, 0.96), Math.min(1.0, valB * 0.98)),
      legL: hsvToHex(lh + 28, clamp(satB * 0.94, 0.68, 0.98), clamp(valB * 0.44, 0.30, 0.50))
    };
  }

  // Konversi koordinat normalisasi [0..1] dari ruang `src_wh` ke video target (drawW x drawH)
  // Selaras 100% dengan `map_norm_pt_to_output` di lib.rs desktop!
  function buildCoordMapper(v2Json, drawW, drawH) {
    const srcWh = Array.isArray(v2Json?.src_wh) && v2Json.src_wh.length >= 2 && Number(v2Json.src_wh[0]) > 0 && Number(v2Json.src_wh[1]) > 0
      ? [Number(v2Json.src_wh[0]), Number(v2Json.src_wh[1])]
      : (Array.isArray(v2Json?.out_wh) && v2Json.out_wh.length >= 2 && Number(v2Json.out_wh[0]) > 0 && Number(v2Json.out_wh[1]) > 0
          ? [Number(v2Json.out_wh[0]), Number(v2Json.out_wh[1])]
          : null);

    if (!srcWh || !drawW || !drawH) {
      return (nx, ny) => [nx * drawW, ny * drawH];
    }

    const sw = srcWh[0];
    const sh = srcWh[1];
    const srcAspect = sw / sh;
    const vidAspect = drawW / drawH;

    // Jika rasio aspek video sama dengan src_wh (mis. video Hi-Res Normal/Slowmo asli 9:16), map langsung
    if (Math.abs(srcAspect - vidAspect) <= 0.03) {
      return (nx, ny) => [nx * drawW, ny * drawH];
    }

    const framing = String(v2Json?.framing || "crop").toLowerCase();
    const faceDetail = Boolean(v2Json?.face_detail);

    if (framing === "pad_blur" || framing === "pad_black") {
      const sc = Math.min(drawW / sw, drawH / sh);
      const ox = (drawW - sw * sc) * 0.5;
      const oy = (drawH - sh * sc) * 0.5;
      return (nx, ny) => [ox + nx * sw * sc, oy + ny * sh * sc];
    }

    // Default crop (sama persis dengan lib.rs: face_detail -> 0.15, normal -> 0.5)
    const sc = Math.max(drawW / sw, drawH / sh);
    const cx = (sw * sc - drawW) * 0.5;
    const cy = (sh * sc - drawH) * (faceDetail ? 0.15 : 0.5);
    return (nx, ny) => [nx * sw * sc - cx, ny * sh * sc - cy];
  }

  // Pemetaan waktu presisi 1:1 (Khusus Video Normal 1x)
  function mapVideoTimeToSourceSec(videoTimeSec, videoDurSec, v2Json, _syncMode = "normal", offsetSec = 0) {
    const jsonDur = Number(v2Json?.duration_sec || 0);
    const t = Math.max(0, Number(videoTimeSec || 0));
    const rawSrc = t + (Number(offsetSec) || 0);
    const clampedSrc = jsonDur > 0 ? clamp(rawSrc, 0, jsonDur) : Math.max(0, rawSrc);
    return {
      srcTimeSec: clampedSrc,
      scale: 1.0,
      isSlowmo: false
    };
  }

  // Deteksi otomatis layout array `tracks`: track-major (v2 Desktop) vs frame-major fallback
  function inspectTracksLayout(v2Json) {
    const tracks = Array.isArray(v2Json?.tracks) ? v2Json.tracks : [];
    const outerLen = tracks.length;
    if (outerLen === 0) {
      return { mode: "empty", trackCount: 0, frameCount: 0, getEntry: () => null };
    }

    let innerMax = 0;
    for (let i = 0; i < outerLen; i += 1) {
      if (Array.isArray(tracks[i]) && tracks[i].length > innerMax) {
        innerMax = tracks[i].length;
      }
    }

    const metricsLen = Array.isArray(v2Json?.metrics) ? v2Json.metrics.length : 0;
    const statusesLen = Array.isArray(v2Json?.statuses) ? v2Json.statuses.length : 0;
    const isTrackMajor =
      outerLen <= innerMax ||
      (metricsLen > 0 && outerLen === metricsLen && innerMax > 1) ||
      (statusesLen > 0 && outerLen === statusesLen && innerMax > 1);

    if (isTrackMajor) {
      return {
        mode: "track-major",
        trackCount: outerLen,
        frameCount: innerMax,
        getEntry: (tIdx, fIdx) => {
          const row = tracks[tIdx];
          if (!Array.isArray(row) || fIdx < 0 || fIdx >= row.length) return null;
          const e = row[fIdx];
          return Array.isArray(e) && e.length >= 2 && Array.isArray(e[1]) ? e : null;
        }
      };
    }

    return {
      mode: "frame-major",
      trackCount: innerMax,
      frameCount: outerLen,
      getEntry: (tIdx, fIdx) => {
        const row = tracks[fIdx];
        if (!Array.isArray(row) || tIdx < 0 || tIdx >= row.length) return null;
        const e = row[tIdx];
        return Array.isArray(e) && e.length >= 2 && Array.isArray(e[1]) ? e : null;
      }
    };
  }

  function getTracksStats(v2Json) {
    const layout = inspectTracksLayout(v2Json);
    return { mode: layout.mode, trackCount: layout.trackCount, frameCount: layout.frameCount };
  }

  // Cache metadata turunan per v2Json (arah hadap kaki + pill anchors zero-phase Gaussian smoothing)
  const _derivedTrackCache = new WeakMap();

  function getDerivedTrackMeta(v2Json) {
    if (!v2Json || typeof v2Json !== "object") return null;
    if (_derivedTrackCache.has(v2Json)) return _derivedTrackCache.get(v2Json);

    const layout = inspectTracksLayout(v2Json);
    const fps = Number(v2Json.fps || v2Json.out_fps || 30);
    const facings = [];
    const pillAnchors = [];

    for (let tIdx = 0; tIdx < layout.trackCount; tIdx += 1) {
      // 1. Estimasi arah hadap horizontal (port estimate_track_facing_x dari lib.rs)
      const votes = [];
      const rawAnchors = new Array(layout.frameCount).fill(null);

      for (let f = 0; f < layout.frameCount; f += 1) {
        const entry = layout.getEntry(tIdx, f);
        if (!entry) continue;
        const bbox = entry[0];
        const kps = entry[1];
        if (Array.isArray(bbox) && bbox.length >= 4) {
          rawAnchors[f] = [Number(bbox[0]) + Number(bbox[2]) * 0.5, Number(bbox[1])];
        }
        if (!Array.isArray(kps) || kps.length < 17) continue;
        const bh = Math.max(0.05, Number(bbox?.[3] || 0.4));

        let earX = null;
        if (kps[3]?.[2] >= 0.25 && kps[4]?.[2] >= 0.25) earX = (kps[3][0] + kps[4][0]) * 0.5;
        else if (kps[3]?.[2] >= 0.25) earX = kps[3][0];
        else if (kps[4]?.[2] >= 0.25) earX = kps[4][0];
        else if (kps[5]?.[2] >= 0.25 && kps[6]?.[2] >= 0.25) earX = (kps[5][0] + kps[6][0]) * 0.5;

        if (kps[0]?.[2] >= 0.28 && earX !== null) {
          const dHead = clamp((kps[0][0] - earX) / (bh * 0.085), -1, 1);
          if (Math.abs(dHead) > 0.14) votes.push(dHead);
        }
        for (const [hi, ki, ai] of [[11, 13, 15], [12, 14, 16]]) {
          if (kps[hi]?.[2] >= 0.30 && kps[ki]?.[2] >= 0.30 && kps[ai]?.[2] >= 0.30) {
            const midX = (kps[hi][0] + kps[ai][0]) * 0.5;
            const bendX = clamp((kps[ki][0] - midX) / (bh * 0.075), -1, 1);
            if (Math.abs(bendX) > 0.22) votes.push(bendX * 1.15);
          }
        }
      }

      votes.sort((a, b) => a - b);
      const facing = votes.length > 0 ? clamp(votes[Math.floor(votes.length / 2)], -1, 1) : 0;
      facings.push(facing);

      // 2. Zero-phase Gaussian smoothing untuk posisi floating status pill (port pill_anchors lib.rs)
      const validIndices = [];
      for (let f = 0; f < layout.frameCount; f += 1) {
        if (rawAnchors[f]) validIndices.push(f);
      }
      if (validIndices.length === 0) {
        pillAnchors.push(rawAnchors);
        continue;
      }

      const filled = new Array(layout.frameCount);
      const firstI = validIndices[0];
      const lastI = validIndices[validIndices.length - 1];
      for (let f = 0; f < firstI; f += 1) filled[f] = rawAnchors[firstI];
      for (let f = lastI; f < layout.frameCount; f += 1) filled[f] = rawAnchors[lastI];
      for (let wi = 0; wi < validIndices.length - 1; wi += 1) {
        const i0 = validIndices[wi];
        const i1 = validIndices[wi + 1];
        const p0 = rawAnchors[i0];
        const p1 = rawAnchors[i1];
        const span = Math.max(1, i1 - i0);
        for (let k = i0; k <= i1; k += 1) {
          const frac = (k - i0) / span;
          filled[k] = [p0[0] + (p1[0] - p0[0]) * frac, p0[1] + (p1[1] - p0[1]) * frac];
        }
      }

      const radX = clamp(Math.round(fps * 0.55), 8, 28);
      const radY = clamp(Math.round(fps * 0.75), 12, 36);
      const sigX = Math.max(2.0, radX * 0.45);
      const sigY = Math.max(2.5, radY * 0.48);
      const smoothed = new Array(layout.frameCount).fill(null);

      for (let f = 0; f < layout.frameCount; f += 1) {
        if (!rawAnchors[f]) continue;
        let sxSum = 0, wxSum = 0;
        const loX = Math.max(0, f - radX);
        const hiX = Math.min(layout.frameCount - 1, f + radX);
        for (let j = loX; j <= hiX; j += 1) {
          const d = (j - f) / sigX;
          const w = Math.exp(-0.5 * d * d);
          sxSum += filled[j][0] * w;
          wxSum += w;
        }
        let sySum = 0, wySum = 0, yMinWin = Infinity;
        const loY = Math.max(0, f - radY);
        const hiY = Math.min(layout.frameCount - 1, f + radY);
        for (let j = loY; j <= hiY; j += 1) {
          const d = (j - f) / sigY;
          const w = Math.exp(-0.5 * d * d);
          sySum += filled[j][1] * w;
          wySum += w;
          if (filled[j][1] < yMinWin) yMinWin = filled[j][1];
        }
        const smX = sxSum / Math.max(1e-5, wxSum);
        const smY = sySum / Math.max(1e-5, wySum);
        smoothed[f] = [smX, smY * 0.72 + yMinWin * 0.28];
      }
      pillAnchors.push(smoothed);
    }

    const meta = { layout, facings, pillAnchors };
    _derivedTrackCache.set(v2Json, meta);
    return meta;
  }

  // Port eksak simulate_foot_points dari lib.rs
  function simulateFootPoints(knee, ankle, facingX, isRightLeg) {
    const shX = ankle[0] - knee[0];
    const shY = ankle[1] - knee[1];
    const shinLen = Math.hypot(shX, shY);
    if (shinLen < 6.0) return null;
    const ux = shX / shinLen;
    const uy = shY / shinLen;
    const footLen = clamp(shinLen * 0.36, 6.5, 42.0);

    if (Math.abs(facingX) >= 0.24) {
      const sSign = facingX >= 0 ? 1 : -1;
      const p1x = uy, p1y = -ux;
      const p2x = -uy, p2y = ux;
      const [px, py] = p1x * sSign >= 0 ? [p1x, p1y] : [p2x, p2y];
      const bx = px * 0.78 + sSign * 0.22;
      const by = py * 0.78 + 0.14;
      const bl = Math.max(1e-4, Math.hypot(bx, by));
      const fx = bx / bl;
      const fy = by / bl;
      const sideScale = clamp(Math.abs(facingX), 0.48, 1.0);
      const heel = [
        ankle[0] + ux * (footLen * 0.24) - fx * (footLen * 0.24 * sideScale),
        ankle[1] + uy * (footLen * 0.24) - fy * (footLen * 0.24 * sideScale)
      ];
      const toe = [
        ankle[0] + ux * (footLen * 0.22) + fx * (footLen * 0.86 * sideScale),
        ankle[1] + uy * (footLen * 0.22) + fy * (footLen * 0.86 * sideScale)
      ];
      return [heel, toe];
    }
    const outX = isRightLeg ? -0.20 : 0.20;
    const heel = [ankle[0] + ux * (footLen * 0.16), ankle[1] + uy * (footLen * 0.16)];
    const toe = [ankle[0] + (outX + facingX * 0.75) * footLen, ankle[1] + footLen * 0.42];
    return [heel, toe];
  }

  function interpolateTrackEntry(entryA, entryB, alpha, exactFrame, idxA, idxB) {
    if (!entryA && !entryB) return null;
    if (!entryA) return { bbox: entryB[0], kps: entryB[1], frameIndex: idxB };
    if (!entryB || alpha <= 0.001) return { bbox: entryA[0], kps: entryA[1], frameIndex: idxA };

    const bboxA = Array.isArray(entryA[0]) ? entryA[0] : null;
    const bboxB = Array.isArray(entryB[0]) ? entryB[0] : null;
    const bbox = bboxA && bboxB && bboxA.length >= 4 && bboxB.length >= 4
      ? [
          bboxA[0] + (bboxB[0] - bboxA[0]) * alpha,
          bboxA[1] + (bboxB[1] - bboxA[1]) * alpha,
          bboxA[2] + (bboxB[2] - bboxA[2]) * alpha,
          bboxA[3] + (bboxB[3] - bboxA[3]) * alpha
        ]
      : (bboxA || bboxB);

    const kpsA = Array.isArray(entryA[1]) ? entryA[1] : [];
    const kpsB = Array.isArray(entryB[1]) ? entryB[1] : [];
    const len = Math.max(kpsA.length, kpsB.length);
    const kps = new Array(len);

    for (let k = 0; k < len; k += 1) {
      const pA = kpsA[k];
      const pB = kpsB[k];
      const okA = Array.isArray(pA) && pA.length >= 3 && Number(pA[2]) >= 0.25;
      const okB = Array.isArray(pB) && pB.length >= 3 && Number(pB[2]) >= 0.25;
      if (okA && okB) {
        kps[k] = [
          pA[0] + (pB[0] - pA[0]) * alpha,
          pA[1] + (pB[1] - pA[1]) * alpha,
          pA[2] + (pB[2] - pA[2]) * alpha
        ];
      } else if (okA) {
        kps[k] = [pA[0], pA[1], pA[2] * (1 - alpha * 0.5)];
      } else if (okB) {
        kps[k] = [pB[0], pB[1], pB[2] * (0.5 + alpha * 0.5)];
      } else {
        kps[k] = [0, 0, 0];
      }
    }

    return { bbox, kps, frameIndex: Math.round(exactFrame), exactFrame };
  }

  function sampleInterpolatedTrack(v2Json, srcTimeSec, trackIdx = 0) {
    const layout = inspectTracksLayout(v2Json);
    const numFrames = layout.frameCount;
    if (numFrames === 0 || layout.trackCount === 0) return null;

    const jsonDur = Number(v2Json?.duration_sec || 0);
    const fps = Number(v2Json?.fps || v2Json?.out_fps || 30);

    let exactFrame = 0;
    if (jsonDur > 0.1 && Math.abs(numFrames / Math.max(1, fps) - jsonDur) > 0.35) {
      exactFrame = (srcTimeSec / jsonDur) * Math.max(0, numFrames - 1);
    } else {
      exactFrame = srcTimeSec * fps;
    }
    exactFrame = clamp(exactFrame, 0, Math.max(0, numFrames - 1));

    const idxA = Math.floor(exactFrame);
    const idxB = Math.min(numFrames - 1, idxA + 1);
    const alpha = exactFrame - idxA;

    const tUse = trackIdx >= 0 && trackIdx < layout.trackCount ? trackIdx : 0;
    const entryA = layout.getEntry(tUse, idxA);
    const entryB = layout.getEntry(tUse, idxB);
    const res = interpolateTrackEntry(entryA, entryB, alpha, exactFrame, idxA, idxB);
    if (res) res.trackIndex = tUse;
    return res;
  }

  // Hitung jendela waktu skeleton & recap card di ruang sumber (detik)
  function computeTimelineWindows(v2Json, videoDurSec = 0, syncMode = "auto", offsetSec = 0, opts = {}) {
    const jsonDur = Math.max(0.5, Number(v2Json?.duration_sec || videoDurSec || 8));
    const mappedFull = mapVideoTimeToSourceSec(1.0, videoDurSec, v2Json, syncMode, 0);
    const scale = mappedFull.scale > 0.05 ? mappedFull.scale : 1.0;
    const effVidDur = videoDurSec > 0.5 ? videoDurSec : jsonDur / scale;

    let skStartSrc = 0;
    let skEndSrc = jsonDur;
    if (Array.isArray(v2Json?.skel_window) && v2Json.skel_window.length >= 2) {
      const w0 = Number(v2Json.skel_window[0]);
      const w1 = Number(v2Json.skel_window[1]);
      if (Number.isFinite(w0) && Number.isFinite(w1) && w1 > w0 + 0.25) {
        skStartSrc = clamp(w0, 0, jsonDur);
        skEndSrc = clamp(w1, skStartSrc + 0.25, jsonDur);
      }
    } else if (opts.respectWindow !== false) {
      skStartSrc = jsonDur * 0.08;
      skEndSrc = jsonDur * 0.82;
    }

    const scanAnim = opts.scanAnim !== undefined ? Boolean(opts.scanAnim) : true;
    const swipeDoneSrc = scanAnim ? skStartSrc + (skEndSrc - skStartSrc) * 0.94 : skEndSrc;

    // Konversi ke waktu video aktual (berlaku untuk Normal 1x maupun Slowmo!)
    const skStartVid = clamp((skStartSrc - (Number(offsetSec) || 0)) / scale, 0, effVidDur);
    const skEndVid = clamp((skEndSrc - (Number(offsetSec) || 0)) / scale, skStartVid + 0.2, effVidDur);

    const reqEcDur = clamp(Number(opts.endCardDur || v2Json?.end_card?.requested_duration_sec || v2Json?.end_card?.duration_sec || 3.5), 1.5, 6.0);
    let ecStartVid = clamp((swipeDoneSrc - (Number(offsetSec) || 0)) / scale, 0, Math.max(0, effVidDur - 0.8));
    let ecDurVid = Math.min(reqEcDur, Math.max(0, effVidDur - ecStartVid));
    if (ecDurVid < 1.2 && effVidDur >= 1.6) {
      ecDurVid = Math.min(reqEcDur, effVidDur * 0.45);
      ecStartVid = Math.max(0, effVidDur - ecDurVid - 0.15);
    }
    const ecEndVid = Math.min(effVidDur, ecStartVid + ecDurVid);

    return {
      jsonDur,
      effVidDur,
      scale,
      isSlowmo: mappedFull.isSlowmo,
      skStartSrc,
      skEndSrc,
      skStartVid,
      skEndVid,
      ecStartVid,
      ecEndVid,
      ecDurVid
    };
  }

  // ==================== 1. DESKTOP-PARITY TECH SKELETON + LASER SCANNER WIPE ====================
  function drawTechSkeletonOverlay(ctx, width, height, v2Json, srcTimeSec, opts = {}) {
    if (!ctx || !v2Json) return null;
    const meta = getDerivedTrackMeta(v2Json);
    if (!meta || meta.layout.frameCount === 0 || meta.layout.trackCount === 0) return null;

    const jsonDur = Math.max(0.5, Number(v2Json.duration_sec || 8));
    let skStart = 0;
    let skEnd = jsonDur;
    if (Array.isArray(v2Json.skel_window) && v2Json.skel_window.length >= 2) {
      const w0 = Number(v2Json.skel_window[0]);
      const w1 = Number(v2Json.skel_window[1]);
      if (Number.isFinite(w0) && Number.isFinite(w1) && w1 > w0 + 0.25) {
        skStart = w0;
        skEnd = w1;
      }
    }

    const respectWin = opts.respectWindow !== false;
    if (respectWin && (srcTimeSec < skStart - 0.02 || srcTimeSec > skEnd + 0.02)) {
      return null;
    }

    const span = Math.max(0.25, skEnd - skStart);
    const u = clamp((srcTimeSec - skStart) / span, 0, 1);

    const baseStyle = v2Json.style && typeof v2Json.style === "object" ? v2Json.style : {};
    const laserHex = normalizeHex(opts.laserColor || baseStyle.laser_color || "#22d3ee");
    const pal = buildLaserPalette(laserHex);
    const masterOp = clamp(Number(opts.opacity ?? baseStyle.opacity ?? 0.62), 0.20, 1.0);
    const thickMult = clamp(Number(opts.thickness ?? baseStyle.thickness ?? 0.62), 0.35, 1.50);
    const useGlow = opts.glow !== undefined ? Boolean(opts.glow) : baseStyle.glow !== false;
    const glowLvl = useGlow ? clamp(Number(opts.glowIntensity ?? baseStyle.glow_intensity ?? 0.85), 0.0, 1.50) : 0.0;
    const scanAnim = opts.scanAnim !== undefined ? Boolean(opts.scanAnim) : true;
    const showAngles = Boolean(opts.showAngles);
    const showStatus = Boolean(opts.showStatus);

    // Fase Animasi Desktop (100% port dari lib.rs generate_tech_skeleton_rgba)
    const popIn = 1 - Math.pow(1 - clamp(u / 0.12, 0, 1), 3);
    const closeRaw = clamp((u - 0.90) / 0.10, 0, 1);
    const closeEase = Math.pow(closeRaw, 1.8);
    const fadePlain = clamp(u / 0.08, 0, 1) * clamp((1 - u) / 0.08, 0, 1);
    const bracketA = scanAnim ? popIn * (1 - closeEase) * (0.35 + 0.65 * masterOp) : 0;

    let skelVisible = false;
    let wipeFrac = 0;
    let laserIntensity = 0;
    let laserVel = 0;
    let laserTrailUp = true;

    if (!scanAnim) {
      skelVisible = fadePlain > 0.01;
      wipeFrac = 1.05;
      laserIntensity = 0;
    } else if (u < 0.14) {
      skelVisible = false;
      wipeFrac = 0;
      laserIntensity = 0;
    } else if (u < 0.42) {
      const p = clamp((u - 0.14) / 0.28, 0, 1);
      wipeFrac = easeInOutQuart(p);
      laserVel = easeInOutVelocity(p);
      const env = Math.min(1, p / 0.14) * Math.min(1, (1 - p) / 0.16);
      laserIntensity = env * (0.65 + 0.35 * laserVel);
      skelVisible = true;
      laserTrailUp = true;
    } else if (u < 0.74) {
      skelVisible = true;
      wipeFrac = 1.05;
      laserIntensity = 0;
    } else if (u < 0.94) {
      const p = clamp((u - 0.74) / 0.20, 0, 1);
      wipeFrac = 1 - easeInOutQuart(p);
      laserVel = easeInOutVelocity(p);
      const env = Math.min(1, p / 0.14) * Math.min(1, (1 - p) / 0.16);
      laserIntensity = env * (0.65 + 0.35 * laserVel);
      skelVisible = true;
      laserTrailUp = false;
    } else {
      skelVisible = false;
      wipeFrac = 0;
      laserIntensity = 0;
    }

    const statusA = !showStatus
      ? 0
      : (!scanAnim
          ? fadePlain * (0.36 + 0.64 * masterOp)
          : (u >= 0.30 && u <= 0.86
              ? clamp((u - 0.30) / 0.09, 0, 1) * clamp((0.86 - u) / 0.09, 0, 1) * (0.36 + 0.64 * masterOp)
              : 0));

    const mapPt = buildCoordMapper(v2Json, width, height);
    const activeSamples = [];
    for (let tIdx = 0; tIdx < meta.layout.trackCount; tIdx += 1) {
      const s = sampleInterpolatedTrack(v2Json, srcTimeSec, tIdx);
      if (s && Array.isArray(s.kps) && s.kps.length >= 13) activeSamples.push(s);
    }
    if (activeSamples.length === 0) return null;

    const drawGlowLine = (a, b, col, lw, alphaMult = 1.0) => {
      if (!a || !b) return;
      ctx.save();
      ctx.globalAlpha = masterOp * alphaMult * (scanAnim ? 1 : fadePlain);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = col;
      if (glowLvl > 0.02) {
        ctx.shadowColor = col;
        ctx.shadowBlur = lw * 2.2 * glowLvl;
      }
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
      if (glowLvl > 0.02) {
        ctx.shadowBlur = 0;
        ctx.strokeStyle = `rgba(255,255,255,${Math.min(0.45, 0.28 * glowLvl).toFixed(2)})`;
        ctx.lineWidth = Math.max(0.55, lw * 0.34);
        ctx.stroke();
      }
      ctx.restore();
    };

    const drawNode = (pt, col, rNode, alphaMult = 1.0) => {
      if (!pt) return;
      ctx.save();
      ctx.globalAlpha = masterOp * alphaMult * (scanAnim ? 1 : fadePlain);
      if (glowLvl > 0.02) {
        ctx.shadowColor = col;
        ctx.shadowBlur = rNode * 2.0 * glowLvl;
      }
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(pt[0], pt[1], rNode, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(pt[0], pt[1], Math.max(0.8, rNode * 0.45), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    };

    const drawArcAngle = (pPrev, pMid, pNext, rad, col, alphaMult = 0.80) => {
      if (!pPrev || !pMid || !pNext) return;
      const a1 = Math.atan2(pPrev[1] - pMid[1], pPrev[0] - pMid[0]);
      const a2 = Math.atan2(pNext[1] - pMid[1], pNext[0] - pMid[0]);
      let diff = a2 - a1;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      if (Math.abs(diff) < 0.18 || Math.abs(diff) > 2.95) return;
      ctx.save();
      ctx.strokeStyle = col;
      ctx.globalAlpha = masterOp * alphaMult * (scanAnim ? 1 : fadePlain);
      ctx.lineWidth = Math.max(1.0, (Math.min(width, height) / 420) * thickMult);
      ctx.beginPath();
      ctx.arc(pMid[0], pMid[1], rad, a1, a1 + diff, diff < 0);
      ctx.stroke();
      ctx.restore();
    };

    for (const sample of activeSamples) {
      const tIdx = sample.trackIndex || 0;
      if (!Array.isArray(sample.bbox) || sample.bbox.length < 4) continue;

      const [bx1, by1] = mapPt(Number(sample.bbox[0]), Number(sample.bbox[1]));
      const [bx2, by2] = mapPt(Number(sample.bbox[0]) + Number(sample.bbox[2]), Number(sample.bbox[1]) + Number(sample.bbox[3]));
      const x0 = clamp(bx1, 2, width - 8);
      const y0 = clamp(by1, 2, height - 8);
      const x1 = clamp(bx2, x0 + 8, width - 2);
      const y1 = clamp(by2, y0 + 12, height - 2);
      const bwS = x1 - x0;
      const bhS = y1 - y0;
      const cxB = (x0 + x1) * 0.5;
      const cyB = (y0 + y1) * 0.5;

      // 1. Kotak Lock Badan (Wireframe tipis + 4 sudut siku warna laser)
      if (bracketA > 0.01) {
        const lockBoost = u < 0.18 ? 0.90 : 0.42;
        const shrinkSc = (1 + (1 - popIn) * 0.05) * (1 - closeEase * 0.14);
        const hx = bwS * 0.5 * shrinkSc;
        const hy = bhS * 0.5 * shrinkSc;
        const rx0 = cxB - hx, rx1 = cxB + hx, ry0 = cyB - hy, ry1 = cyB + hy;
        const corner = clamp(Math.min(bwS, bhS) * 0.21, 8, 34) * (1 - closeEase * 0.65);

        ctx.save();
        ctx.strokeStyle = pal.laser;
        ctx.globalAlpha = bracketA * (u < 0.18 ? 0.30 : 0.12);
        ctx.lineWidth = Math.max(0.8, Math.min(width, height) / 720);
        ctx.strokeRect(rx0, ry0, rx1 - rx0, ry1 - ry0);

        ctx.globalAlpha = bracketA * lockBoost;
        if (glowLvl > 0.02) {
          ctx.shadowColor = pal.laser;
          ctx.shadowBlur = 7 * glowLvl;
        }
        ctx.lineWidth = Math.max(1.4, (Math.min(width, height) / 360) * clamp(thickMult, 0.65, 1.35));
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(rx0, ry0 + corner); ctx.lineTo(rx0, ry0); ctx.lineTo(rx0 + corner, ry0);
        ctx.moveTo(rx1 - corner, ry0); ctx.lineTo(rx1, ry0); ctx.lineTo(rx1, ry0 + corner);
        ctx.moveTo(rx0, ry1 - corner); ctx.lineTo(rx0, ry1); ctx.lineTo(rx0 + corner, ry1);
        ctx.moveTo(rx1 - corner, ry1); ctx.lineTo(rx1, ry1); ctx.lineTo(rx1, ry1 - corner);
        ctx.stroke();
        ctx.restore();
      }

      const laserY = y0 + bhS * wipeFrac;

      // 2. Tech Skeleton + Simulasi Telapak Kaki (clip ketat di atas laserY saat wipe IN/OUT)
      if (skelVisible && wipeFrac > 0.01) {
        const pts = new Array(17).fill(null);
        for (let ki = 0; ki < Math.min(17, sample.kps.length); ki += 1) {
          const kp = sample.kps[ki];
          if (Array.isArray(kp) && kp.length >= 3 && Number(kp[2]) >= 0.28) {
            pts[ki] = mapPt(Number(kp[0]), Number(kp[1]));
          }
        }

        const midSh = pts[5] && pts[6] ? [(pts[5][0] + pts[6][0]) * 0.5, (pts[5][1] + pts[6][1]) * 0.5] : null;
        const midHip = pts[11] && pts[12] ? [(pts[11][0] + pts[12][0]) * 0.5, (pts[11][1] + pts[12][1]) * 0.5] : null;
        const headAnchor = pts[3] && pts[4]
          ? [(pts[3][0] + pts[4][0]) * 0.5, (pts[3][1] + pts[4][1]) * 0.5]
          : (pts[3] || pts[4] || pts[0]);
        const neckTop = headAnchor && midSh
          ? [midSh[0] + (headAnchor[0] - midSh[0]) * 0.40, midSh[1] + (headAnchor[1] - midSh[1]) * 0.40]
          : null;

        const facingX = meta.facings[tIdx] || 0;
        const footL = pts[13] && pts[15] ? simulateFootPoints(pts[13], pts[15], facingX, false) : null;
        const footR = pts[14] && pts[16] ? simulateFootPoints(pts[14], pts[16], facingX, true) : null;

        const lw = clamp(bhS * 0.0085 * thickMult, 1.3, 4.6);
        const flw = Math.max(1.1, lw * 0.86);
        const nr = clamp(bhS * 0.0115 * thickMult, 2.0, 6.2);

        ctx.save();
        if (wipeFrac < 1.02) {
          ctx.beginPath();
          ctx.rect(0, 0, width, Math.max(0, laserY));
          ctx.clip();
        }

        // Sisi KIRI (Lebih gelap)
        drawGlowLine(pts[5], pts[7], pal.armL, lw, 0.90);
        drawGlowLine(pts[7], pts[9], pal.armL, lw, 0.90);
        drawGlowLine(midHip, pts[11], pal.hipL, lw, 0.90);
        drawGlowLine(pts[11], pts[13], pal.legL, lw, 0.90);
        drawGlowLine(pts[13], pts[15], pal.legL, lw, 0.90);
        if (pts[15] && footL) {
          drawGlowLine(pts[15], footL[0], pal.legL, flw, 0.86);
          drawGlowLine(pts[15], footL[1], pal.legL, flw, 0.88);
          drawGlowLine(footL[0], footL[1], pal.legL, flw * 0.92, 0.90);
        }

        // Torso Tengah (Terang)
        drawGlowLine(neckTop, midSh, pal.torso, lw, 0.94);
        drawGlowLine(midSh, midHip, pal.torso, lw, 0.94);
        drawGlowLine(pts[5], pts[6], pal.torso, lw, 0.94);
        drawGlowLine(pts[11], pts[12], pal.hipL, lw, 0.90);

        // Sisi KANAN (Lebih cerah selaras laser)
        drawGlowLine(pts[6], pts[8], pal.armR, lw, 1.0);
        drawGlowLine(pts[8], pts[10], pal.armR, lw, 1.0);
        drawGlowLine(midHip, pts[12], pal.hipR, lw, 1.0);
        drawGlowLine(pts[12], pts[14], pal.legR, lw, 1.0);
        drawGlowLine(pts[14], pts[16], pal.legR, lw, 1.0);
        if (pts[16] && footR) {
          drawGlowLine(pts[16], footR[0], pal.legR, flw, 0.92);
          drawGlowLine(pts[16], footR[1], pal.legR, flw, 0.95);
          drawGlowLine(footR[0], footR[1], pal.legR, flw * 0.92, 0.96);
        }

        // Busur Sudut Siku/Lutut (opsional, unchecked by default)
        if (showAngles) {
          const arcArm = clamp(bhS * 0.044, 7, 24);
          const arcLeg = clamp(bhS * 0.054, 9, 30);
          drawArcAngle(pts[5], pts[7], pts[9], arcArm, pal.armL, 0.78);
          drawArcAngle(pts[6], pts[8], pts[10], arcArm, pal.armR, 0.86);
          drawArcAngle(pts[11], pts[13], pts[15], arcLeg, pal.legL, 0.78);
          drawArcAngle(pts[12], pts[14], pts[16], arcLeg, pal.legR, 0.86);
        }

        // Sendi (Nodes)
        [5, 7, 9].forEach((ki) => drawNode(pts[ki], pal.armL, nr * 0.92, 0.90));
        drawNode(pts[11], pal.hipL, nr * 0.92, 0.90);
        [13, 15].forEach((ki) => drawNode(pts[ki], pal.legL, nr * 0.92, 0.90));
        if (footL) {
          drawNode(footL[0], pal.legL, nr * 0.62, 0.84);
          drawNode(footL[1], pal.legL, nr * 0.72, 0.88);
        }

        drawNode(neckTop, pal.torso, nr * 0.78, 0.90);
        drawNode(midSh, pal.torso, nr * 0.84, 0.94);
        drawNode(midHip, pal.hipR, nr * 0.86, 0.94);

        [6, 8, 10].forEach((ki) => drawNode(pts[ki], pal.armR, nr, 1.0));
        drawNode(pts[12], pal.hipR, nr, 1.0);
        [14, 16].forEach((ki) => drawNode(pts[ki], pal.legR, nr, 1.0));
        if (footR) {
          drawNode(footR[0], pal.legR, nr * 0.66, 0.92);
          drawNode(footR[1], pal.legR, nr * 0.78, 0.96);
        }

        ctx.restore();
      }

      // 3. Garis Laser Horizontal Scan IN (sapu turun) & Scan OUT (sapu naik)
      if (laserIntensity > 0.01) {
        const padX = clamp(bwS * 0.18, 12, 68);
        const lx0 = Math.max(0, x0 - padX);
        const lx1 = Math.min(width, x1 + padX);
        const beamH = clamp(bhS * (0.032 + 0.034 * laserVel) * (0.55 + 0.50 * glowLvl), 10, 48);

        ctx.save();
        ctx.globalAlpha = laserIntensity * (0.48 + 0.52 * masterOp);

        // Trail halus arah sapuan laser
        const trailY0 = laserTrailUp ? laserY - beamH : laserY;
        const trailY1 = laserTrailUp ? laserY : laserY + beamH;
        const tGrad = ctx.createLinearGradient(0, trailY0, 0, trailY1);
        if (laserTrailUp) {
          tGrad.addColorStop(0, "transparent");
          tGrad.addColorStop(1, hexToRgba(pal.laser, 0.28 + 0.14 * glowLvl));
        } else {
          tGrad.addColorStop(0, hexToRgba(pal.laser, 0.28 + 0.14 * glowLvl));
          tGrad.addColorStop(1, "transparent");
        }
        ctx.fillStyle = tGrad;
        ctx.fillRect(lx0, Math.min(trailY0, trailY1), lx1 - lx0, beamH);

        // Garis laser utama (fade ujung kiri-kanan)
        const lg = ctx.createLinearGradient(lx0, laserY, lx1, laserY);
        lg.addColorStop(0, "transparent");
        lg.addColorStop(0.18, pal.laser);
        lg.addColorStop(0.5, "#ffffff");
        lg.addColorStop(0.82, pal.laser);
        lg.addColorStop(1, "transparent");
        ctx.strokeStyle = lg;
        if (glowLvl > 0.02) {
          ctx.shadowColor = pal.laser;
          ctx.shadowBlur = 16 * glowLvl;
        }
        ctx.lineWidth = Math.max(2.4, Math.min(width, height) / 240);
        ctx.beginPath();
        ctx.moveTo(lx0, laserY);
        ctx.lineTo(lx1, laserY);
        ctx.stroke();

        // Inti putih tajam di tengah tubuh pelari
        ctx.shadowBlur = 0;
        ctx.strokeStyle = "rgba(255,255,255,0.92)";
        ctx.lineWidth = Math.max(1.0, Math.min(width, height) / 560);
        ctx.beginPath();
        ctx.moveTo(x0, laserY);
        ctx.lineTo(x1, laserY);
        ctx.stroke();
        ctx.restore();
      }

      // 4. Floating Stabilized Status Pill (FORM 89 EXCELLENT) di atas kepala
      if (statusA > 0.01) {
        const trkMetric = Array.isArray(v2Json.metrics) ? v2Json.metrics[tIdx] : null;
        const gradeRaw = String(
          (Array.isArray(v2Json.statuses) && v2Json.statuses[tIdx]) ||
          trkMetric?.grade ||
          v2Json.hero_metrics?.grade ||
          "GOOD"
        ).toUpperCase();
        const scoreVal = trkMetric?.score ?? v2Json.hero_metrics?.score;
        const accentMap = {
          IMPRESSIVE: "#facc15",
          EXCELLENT: "#34d399",
          GREAT: "#38bdf8",
          FAIR: "#f87171",
          GOOD: pal.laser
        };
        const accent = accentMap[gradeRaw] || pal.laser;
        const gradeText = scoreVal != null ? `${Math.min(99, Math.round(Number(scoreVal)))} ${gradeRaw}` : gradeRaw;

        const fz = clamp(Math.round(Math.min(width, height) * 0.024), 10, 22);
        const fIdxClamped = clamp(sample.frameIndex || 0, 0, meta.layout.frameCount - 1);
        const anchorNorm = meta.pillAnchors[tIdx]?.[fIdxClamped];
        let pCx = cxB;
        let pTop = y0;
        if (anchorNorm) {
          const [ax, ay] = mapPt(anchorNorm[0], anchorNorm[1]);
          pCx = ax;
          pTop = ay;
        }

        ctx.save();
        ctx.globalAlpha = statusA;
        ctx.font = `800 ${fz}px ${FONT_SANS}`;
        const w1 = ctx.measureText("FORM ").width;
        const w2 = ctx.measureText(gradeText).width;
        const padX = Math.max(7, fz * 0.65);
        const dotR = Math.max(2.6, fz * 0.24);
        const pillW = padX + dotR * 2 + fz * 0.45 + w1 + w2 + padX;
        const pillH = fz + Math.max(8, fz * 0.72);
        const px = clamp(pCx - pillW * 0.5, 8, Math.max(8, width - pillW - 8));
        const py = clamp(pTop - pillH - Math.max(8, fz * 0.55), 8, Math.max(8, height - pillH - 8));

        roundRectPath(ctx, px, py, pillW, pillH, pillH * 0.48);
        ctx.fillStyle = "rgba(10, 15, 28, 0.80)";
        ctx.fill();
        ctx.strokeStyle = accent;
        ctx.lineWidth = Math.max(1.2, fz * 0.1);
        ctx.stroke();

        // Glowing dot
        if (glowLvl > 0.02) {
          ctx.shadowColor = accent;
          ctx.shadowBlur = 6 * glowLvl;
        }
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.arc(px + padX + dotR, py + pillH * 0.5, dotR, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;

        ctx.textBaseline = "middle";
        ctx.textAlign = "left";
        const tx = px + padX + dotR * 2 + fz * 0.45;
        ctx.fillStyle = "rgba(255,255,255,0.78)";
        ctx.fillText("FORM ", tx, py + pillH * 0.52);
        ctx.fillStyle = accent;
        ctx.fillText(gradeText, tx + w1, py + pillH * 0.52);
        ctx.restore();
      }
    }

    return activeSamples[0];
  }

  // ==================== 2. COMPACT LIVE HUD (OPSIONAL, UNCHECKED BY DEFAULT) ====================
  function drawCompactVideoHud(ctx, width, height, clip, formObj, trackInfo, laserColor = "#22d3ee") {
    if (!ctx || !formObj) return;
    const minDim = Math.min(width, height);
    const pad = Math.round(minDim * 0.028);
    const boxW = Math.min(Math.round(width * 0.52), 340);
    const fzTitle = clamp(Math.round(minDim * 0.024), 11, 18);
    const fzSub = clamp(Math.round(minDim * 0.019), 9.5, 14);
    const lineH = Math.round(fzSub * 1.42);
    const rows = [];
    if (formObj.cadence_est != null) rows.push(`CAD ${formObj.cadence_est} spm`);
    if (formObj.sym != null) rows.push(`SYM ${formObj.sym}%`);
    if (formObj.lean != null) rows.push(`LEAN ${formObj.lean}°`);
    if (trackInfo?.spotPaceText) rows.push(`PACE ${trackInfo.spotPaceText}`);

    const boxH = fzTitle + lineH * Math.max(1, Math.ceil(rows.length / 2)) + 20;
    const x = pad;
    const y = height - boxH - pad;

    ctx.save();
    roundRectPath(ctx, x, y, boxW, boxH, 12);
    ctx.fillStyle = "rgba(9, 15, 28, 0.76)";
    ctx.fill();
    ctx.strokeStyle = hexToRgba(laserColor, 0.55);
    ctx.lineWidth = 1.4;
    ctx.stroke();

    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.font = `800 ${fzTitle}px ${FONT_SANS}`;
    ctx.fillStyle = "#f8fafc";
    const scoreTxt = formObj.score != null ? `FORM ${formObj.score}` : "WANS FORM";
    ctx.fillText(scoreTxt, x + 12, y + 9);

    if (formObj.grade) {
      ctx.textAlign = "right";
      ctx.fillStyle = laserColor;
      ctx.fillText(String(formObj.grade).toUpperCase(), x + boxW - 12, y + 9);
    }

    ctx.textAlign = "left";
    ctx.font = `600 ${fzSub}px ${FONT_SANS}`;
    ctx.fillStyle = "#cbd5e1";
    for (let i = 0; i < rows.length; i += 2) {
      const pair = rows.slice(i, i + 2).join("  ·  ");
      ctx.fillText(pair, x + 12, y + 14 + fzTitle + Math.floor(i / 2) * lineH);
    }
    ctx.restore();
  }

  // ==================== 3. DESKTOP-PARITY RECAP FORM DATA CARD (4 TEMA + 2 GAYA PANEL) ====================
  function getRecapCardPalette(themeMode, grade, isHud) {
    const th = ["gelap", "terang", "putih", "warna"].includes(themeMode) ? themeMode : "warna";
    const gradeColorMap = {
      IMPRESSIVE: "#facc15",
      EXCELLENT: "#34d399",
      GREAT: "#38bdf8",
      FAIR: "#fbbf24",
      GOOD: "#22d3ee"
    };
    const gradeAccent = gradeColorMap[String(grade || "GOOD").toUpperCase()] || "#22d3ee";

    if (th === "terang") {
      return {
        isHud: Boolean(isHud),
        backdrop: isHud ? "rgba(244, 247, 252, 0.30)" : "rgba(10, 14, 24, 0.44)",
        cardBg: "rgba(244, 247, 252, 0.92)",
        cardBorder: "rgba(148, 163, 184, 0.50)",
        divider: "rgba(100, 116, 139, 0.24)",
        icon: "#0f172a",
        primary: "#0f172a",
        secondary: "#1e293b",
        muted: "#475569",
        pillBg: "rgba(15, 23, 42, 0.08)",
        pillBorder: "#0f172a",
        pillText: "#0f172a",
        ringTrack: "rgba(148, 163, 184, 0.38)",
        ringFill: "#0f172a",
        barTrack: "rgba(148, 163, 184, 0.38)",
        barFills: ["#0f172a", "#1e293b", "#334155"],
        unitColor: "#334155"
      };
    }
    if (th === "putih") {
      return {
        isHud: Boolean(isHud),
        backdrop: isHud ? "rgba(6, 10, 18, 0.38)" : "rgba(8, 12, 22, 0.54)",
        cardBg: "rgba(15, 22, 36, 0.84)",
        cardBorder: "rgba(248, 250, 252, 0.32)",
        divider: "rgba(248, 250, 252, 0.22)",
        icon: "#ffffff",
        primary: "#ffffff",
        secondary: "#f8fafc",
        muted: "#e2e8f0",
        pillBg: "rgba(255, 255, 255, 0.10)",
        pillBorder: "rgba(255, 255, 255, 0.85)",
        pillText: "#ffffff",
        ringTrack: "rgba(255, 255, 255, 0.24)",
        ringFill: "#ffffff",
        barTrack: "rgba(255, 255, 255, 0.24)",
        barFills: ["#ffffff", "#ffffff", "#ffffff"],
        unitColor: "#e2e8f0"
      };
    }
    if (th === "gelap") {
      return {
        isHud: Boolean(isHud),
        backdrop: isHud ? "rgba(6, 9, 16, 0.42)" : "rgba(6, 9, 16, 0.58)",
        cardBg: "rgba(10, 14, 24, 0.92)",
        cardBorder: "rgba(148, 163, 184, 0.28)",
        divider: "rgba(148, 163, 184, 0.20)",
        icon: "#e2e8f0",
        primary: "#f1f5f9",
        secondary: "#cbd5e1",
        muted: "#94a3b8",
        pillBg: "rgba(148, 163, 184, 0.12)",
        pillBorder: "rgba(203, 213, 225, 0.65)",
        pillText: "#e2e8f0",
        ringTrack: "rgba(100, 116, 139, 0.34)",
        ringFill: "#e2e8f0",
        barTrack: "rgba(100, 116, 139, 0.34)",
        barFills: ["#e2e8f0", "#cbd5e1", "#94a3b8"],
        unitColor: "#94a3b8"
      };
    }
    return {
      isHud: Boolean(isHud),
      backdrop: isHud ? "rgba(6, 10, 18, 0.38)" : "rgba(8, 12, 22, 0.54)",
      cardBg: "rgba(12, 18, 32, 0.88)",
      cardBorder: "rgba(56, 189, 248, 0.34)",
      divider: "rgba(148, 163, 184, 0.22)",
      icon: gradeAccent,
      primary: "#f8fafc",
      secondary: "#e2e8f0",
      muted: "#94a3b8",
      pillBg: "rgba(16, 185, 129, 0.14)",
      pillBorder: gradeAccent,
      pillText: gradeAccent,
      ringTrack: "rgba(148, 163, 184, 0.28)",
      ringFill: gradeAccent,
      barTrack: "rgba(148, 163, 184, 0.28)",
      barFills: ["#34d399", "#38bdf8", "#a78bfa"],
      unitColor: "#38bdf8"
    };
  }

  // Grafik Rekap Form Data — Proporsional 100% di semua resolusi (Anti-Tabrakan, Tajam & Bersih)
  function drawEndCardFrame(ctx, width, height, clip, formObj, trackInfo, opts = {}) {
    if (!ctx || !formObj) return;
    const localT = Number(opts.localT ?? 1.5);
    const dur = Math.max(0.5, Number(opts.durationSec ?? 3.5));
    const animSc = clamp(dur / 1.65, 0.42, 1.0);
    const fadeInD = Math.max(0.14, 0.24 * animSc);
    const fadeOutD = Math.max(0.14, 0.26 * animSc);
    const fadeIn = clamp(localT / fadeInD, 0, 1);
    const fadeOut = clamp((dur - localT) / fadeOutD, 0, 1);
    const fadeAlpha = fadeIn * fadeOut;
    if (fadeAlpha <= 0.004) return;

    const pRaw = clamp(localT / Math.min(1.35, dur * 0.62), 0, 1);
    const theme = String(opts.endCardTheme || "warna").toLowerCase();
    const panel = String(opts.endCardPanel || "panel").toLowerCase();
    const isHud = panel === "hud";
    const uScale = clamp(Number(opts.endCardScale ?? 0.96), 0.65, 1.18);

    const sc = clamp(Math.round(Number(formObj.score ?? 85)), 0, 100);
    const grade = String(
      formObj.grade || (sc >= 90 ? "IMPRESSIVE" : sc >= 82 ? "EXCELLENT" : sc >= 74 ? "GREAT" : "GOOD")
    ).toUpperCase();
    const sym = clamp(Math.round(Number(formObj.sym ?? 90)), 0, 100);
    const stab = clamp(Math.round(Number(formObj.stab ?? 85)), 0, 100);
    const kneeSc = clamp(Math.round(Number(formObj.knee_score ?? formObj.elbow_score ?? 85)), 0, 100);

    const cadenceNum = formObj.cadence_est != null ? `${Math.round(Number(formObj.cadence_est))}` : "--";
    const leanStr = formObj.lean != null ? `${Number(formObj.lean).toFixed(1)}°` : "--°";
    const kneeStr = formObj.knee != null ? `${Number(formObj.knee).toFixed(1)}°` : "--°";
    const elbowStr = formObj.elbow != null ? `${Number(formObj.elbow).toFixed(1)}°` : "--°";
    const hipStr = formObj.hip != null ? `${Number(formObj.hip).toFixed(1)}°` : "--°";
    const bounceCm = formObj.bounce_cm != null
      ? Number(formObj.bounce_cm)
      : (formObj.bounce != null ? Number((Number(formObj.bounce) * 1.7).toFixed(1)) : null);
    const bounceNum = bounceCm != null ? bounceCm.toFixed(1) : "--";

    const showGpx = Boolean(trackInfo && (trackInfo.totalKm || trackInfo.spotPaceText || trackInfo.avgPaceText || trackInfo.spotHr));
    const pal = getRecapCardPalette(theme, grade, isHud);

    const ringEase = easeOutCubic((pRaw - 0.05) / 0.65);
    const barEase = (i) => easeOutCubic((pRaw - (0.08 + i * 0.08)) / 0.58);
    const metricsEase = easeOutCubic((pRaw - 0.22) / 0.48);

    ctx.save();
    ctx.globalAlpha = fadeAlpha;

    // Scrim gelap lembut agar teks kontras namun video bergerak tetap jernih
    ctx.fillStyle = pal.backdrop;
    ctx.fillRect(0, 0, width, height);

    const baseRatio = height > width ? 0.88 : 0.62;
    const cardW = Math.min(width * 0.94, width * baseRatio * uScale);
    const cardH = Math.min(height * 0.84, cardW * (showGpx ? 0.82 : 0.72));
    const cardX = (width - cardW) * 0.5;
    const cardY = (height - cardH) * 0.5;

    if (!isHud) {
      const rad = Math.max(8, cardW * 0.030);
      roundRectPath(ctx, cardX, cardY, cardW, cardH, rad);
      ctx.fillStyle = pal.cardBg;
      ctx.fill();
      ctx.strokeStyle = pal.cardBorder;
      ctx.lineWidth = Math.max(1, cardW * 0.0026);
      ctx.stroke();
    }

    const padX = cardW * 0.048;
    const innerW = cardW - padX * 2;
    const xL = cardX + padX;
    const xR = cardX + cardW - padX;

    const applyHudShadow = () => {
      if (isHud) {
        ctx.shadowColor = theme === "terang" ? "rgba(255,255,255,0.65)" : "rgba(0,0,0,0.82)";
        ctx.shadowBlur = Math.max(3, cardH * 0.014);
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = Math.max(1, cardH * 0.004);
      } else {
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
      }
    };

    // Zona vertikal proporsional ketat (total = 1.00 * cardH)
    const div1Y = cardY + cardH * 0.205;
    const div2Y = cardY + cardH * (showGpx ? 0.515 : 0.565);
    const div3Y = cardY + cardH * (showGpx ? 0.770 : 0.900);
    const div4Y = cardY + cardH * 0.915;

    // 1. HEADER (0.00 .. 0.205)
    const headMidY = cardY + (div1Y - cardY) * 0.50;
    const iconS = cardH * 0.040;
    const icX = xL + iconS * 0.65;
    const icY = headMidY;

    applyHudShadow();
    ctx.strokeStyle = pal.icon;
    ctx.fillStyle = pal.icon;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(1.2, iconS * 0.16);
    ctx.beginPath();
    ctx.arc(icX + iconS * 0.25, icY - iconS * 0.65, iconS * 0.22, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(icX + iconS * 0.08, icY - iconS * 0.28);
    ctx.lineTo(icX - iconS * 0.10, icY + iconS * 0.22);
    ctx.moveTo(icX - iconS * 0.42, icY - iconS * 0.02);
    ctx.lineTo(icX + iconS * 0.08, icY - iconS * 0.26);
    ctx.lineTo(icX + iconS * 0.52, icY - iconS * 0.08);
    ctx.moveTo(icX - iconS * 0.10, icY + iconS * 0.22);
    ctx.lineTo(icX - iconS * 0.48, icY + iconS * 0.72);
    ctx.moveTo(icX - iconS * 0.10, icY + iconS * 0.22);
    ctx.lineTo(icX + iconS * 0.34, icY + iconS * 0.44);
    ctx.lineTo(icX + iconS * 0.22, icY + iconS * 0.85);
    ctx.stroke();

    // Grade Pill kanan atas (ukur dulu agar subtitle/judul tidak pernah menabrak pill!)
    const pillFz = cardH * 0.028;
    ctx.font = `800 ${pillFz.toFixed(1)}px ${FONT_SANS}`;
    const pillTxtW = ctx.measureText(grade).width;
    const pillW = Math.max(cardW * 0.18, pillTxtW + cardW * 0.055);
    const pillH = cardH * 0.078;
    const pillX = xR - pillW;
    const pillY = headMidY - pillH * 0.50;

    const titleX = xL + iconS * 2.05;
    const maxTitleW = Math.max(40, pillX - titleX - cardW * 0.025);
    const titleFz = cardH * 0.050;
    const subFz = cardH * 0.025;

    ctx.textAlign = "left";
    ctx.textBaseline = "bottom";
    ctx.fillStyle = pal.primary;
    ctx.font = `800 ${titleFz.toFixed(1)}px ${FONT_SANS}`;
    ctx.fillText("Wans Form Analyzer", titleX, headMidY - cardH * 0.004, maxTitleW);

    const subParts = [
      clip?.event_name || opts.eventName || "",
      clip?.spot_name || opts.spotName || "",
      opts.dateLabel || ""
    ].filter(Boolean);
    ctx.textBaseline = "top";
    ctx.fillStyle = pal.muted;
    ctx.font = `600 ${subFz.toFixed(1)}px ${FONT_SANS}`;
    ctx.fillText(subParts.length > 0 ? subParts.join(" · ") : "Wans Running Form AI", titleX, headMidY + cardH * 0.012, maxTitleW);

    // Gambar Grade Pill
    ctx.save();
    ctx.shadowBlur = 0;
    roundRectPath(ctx, pillX, pillY, pillW, pillH, pillH * 0.5);
    ctx.fillStyle = pal.pillBg;
    ctx.fill();
    ctx.strokeStyle = pal.pillBorder;
    ctx.lineWidth = Math.max(1.0, cardH * 0.0032);
    ctx.stroke();
    ctx.fillStyle = pal.pillText;
    ctx.font = `800 ${pillFz.toFixed(1)}px ${FONT_SANS}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(grade, pillX + pillW * 0.5, pillY + pillH * 0.52);
    ctx.restore();

    // Garis pemisah horizontal
    const drawDiv = (y) => {
      ctx.save();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = pal.divider;
      ctx.lineWidth = Math.max(0.8, cardH * 0.0022);
      ctx.beginPath();
      ctx.moveTo(xL, y);
      ctx.lineTo(xR, y);
      ctx.stroke();
      ctx.restore();
    };
    drawDiv(div1Y);
    drawDiv(div2Y);
    drawDiv(div3Y);
    if (showGpx) drawDiv(div4Y);

    // 2. ZONA TENGAH: SCORE RING + 3 PROGRESS BARS (SLOT-BASED -> ZERO OVERLAP)
    const midH = div2Y - div1Y;
    const ringR = Math.min(midH * 0.36, cardW * 0.105);
    const ringCx = xL + ringR + cardW * 0.018;
    const ringCy = div1Y + midH * 0.50;
    const ringLw = Math.max(2.5, ringR * 0.17);

    applyHudShadow();
    ctx.beginPath();
    ctx.arc(ringCx, ringCy, ringR, 0, Math.PI * 2);
    ctx.strokeStyle = pal.ringTrack;
    ctx.lineWidth = ringLw;
    ctx.stroke();

    const curSweep = (sc / 100) * ringEase * Math.PI * 2;
    if (curSweep > 0.01) {
      ctx.beginPath();
      ctx.arc(ringCx, ringCy, ringR, -Math.PI * 0.5, -Math.PI * 0.5 + curSweep);
      ctx.strokeStyle = pal.ringFill;
      ctx.lineWidth = ringLw;
      ctx.lineCap = "round";
      ctx.stroke();
    }

    const animScore = Math.round(sc * ringEase);
    ctx.fillStyle = pal.primary;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `800 ${(ringR * 0.66).toFixed(1)}px ${FONT_SANS}`;
    ctx.fillText(String(animScore), ringCx, ringCy - ringR * 0.12);
    ctx.fillStyle = pal.muted;
    ctx.font = `600 ${(ringR * 0.25).toFixed(1)}px ${FONT_SANS}`;
    ctx.fillText("/ 100", ringCx, ringCy + ringR * 0.38);

    const barX0 = ringCx + ringR + cardW * 0.055;
    const barW = Math.max(24, xR - barX0);
    const midPadV = midH * 0.09;
    const slotH = (midH - midPadV * 2) / 3;
    const barLblFz = Math.min(slotH * 0.35, cardH * 0.030);
    const barH = Math.max(2.2, Math.min(slotH * 0.23, cardH * 0.018));

    const bars = [
      { label: "Symmetry", pct: sym },
      { label: "Stability", pct: stab },
      { label: "Knee Mechanics", pct: kneeSc }
    ];
    bars.forEach((b, bi) => {
      const slotTop = div1Y + midPadV + bi * slotH;
      const be = barEase(bi);
      const lblY = slotTop + slotH * 0.04;
      const by = slotTop + slotH * 0.58;

      applyHudShadow();
      ctx.font = `700 ${barLblFz.toFixed(1)}px ${FONT_SANS}`;
      ctx.textBaseline = "top";
      ctx.textAlign = "left";
      ctx.fillStyle = pal.secondary;
      ctx.fillText(b.label, barX0, lblY, barW * 0.78);

      ctx.textAlign = "right";
      ctx.fillStyle = pal.primary;
      ctx.fillText(`${Math.round(b.pct * be)}%`, xR, lblY);

      ctx.save();
      ctx.shadowBlur = 0;
      roundRectPath(ctx, barX0, by, barW, barH, barH * 0.5);
      ctx.fillStyle = pal.barTrack;
      ctx.fill();

      const fw = Math.max(0, barW * (b.pct / 100) * be);
      if (fw > 1) {
        roundRectPath(ctx, barX0, by, fw, barH, barH * 0.5);
        ctx.fillStyle = pal.barFills[bi];
        ctx.fill();
      }
      ctx.restore();
    });

    // 3. GRID 3x2 METRIK BIOMEKANIK (2 BARIS RAPI DENGAN JARAK LEGA)
    const gridH = div3Y - div2Y;
    const gPadV = gridH * 0.09;
    const rowH = (gridH - gPadV * 2) / 2;
    const mLblFz = Math.min(rowH * 0.22, cardH * 0.022);
    const mValFz = Math.min(rowH * 0.44, cardH * 0.047);
    const mUnitFz = mValFz * 0.54;

    const colW = innerW / 3;
    const cols = [xL, xL + colW, xL + colW * 2];
    const r1Top = div2Y + gPadV;
    const r2Top = div2Y + gPadV + rowH;

    const metricsList = [
      [cols[0], r1Top, "CADENCE", cadenceNum, " spm"],
      [cols[1], r1Top, "BODY LEAN", leanStr, ""],
      [cols[2], r1Top, "KNEE ANGLE", kneeStr, ""],
      [cols[0], r2Top, "ELBOW ANGLE", elbowStr, ""],
      [cols[1], r2Top, "HIP ANGLE", hipStr, ""],
      [cols[2], r2Top, "BOUNCE", bounceNum, bounceNum !== "--" ? " cm" : ""]
    ];

    ctx.save();
    ctx.globalAlpha = fadeAlpha * metricsEase;
    applyHudShadow();
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    metricsList.forEach(([mx, rTop, mlbl, mval, munit]) => {
      const lblY = rTop + rowH * 0.06;
      const valY = rTop + rowH * 0.36;
      ctx.fillStyle = pal.muted;
      ctx.font = `700 ${mLblFz.toFixed(1)}px ${FONT_SANS}`;
      ctx.fillText(mlbl, mx, lblY, colW * 0.94);

      ctx.fillStyle = pal.primary;
      ctx.font = `800 ${mValFz.toFixed(1)}px ${FONT_SANS}`;
      ctx.fillText(mval, mx, valY, colW * 0.72);
      if (munit) {
        const vw = Math.min(colW * 0.72, ctx.measureText(mval).width);
        ctx.fillStyle = pal.unitColor;
        ctx.font = `700 ${mUnitFz.toFixed(1)}px ${FONT_SANS}`;
        ctx.fillText(munit, mx + vw, valY + (mValFz - mUnitFz) * 0.78);
      }
    });
    ctx.restore();

    // 4. BARIS OPSIONAL GPX/FIT
    if (showGpx) {
      const gpxH = div4Y - div3Y;
      ctx.save();
      ctx.globalAlpha = fadeAlpha * metricsEase;
      applyHudShadow();
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      const gpxHeadFz = Math.min(gpxH * 0.17, cardH * 0.022);
      ctx.fillStyle = pal.secondary;
      ctx.font = `700 ${gpxHeadFz.toFixed(1)}px ${FONT_SANS}`;
      ctx.fillText(`SYNC · ${String(trackInfo.format || "GPX").toUpperCase()}`, xL, div3Y + gpxH * 0.10);

      const gpxLblY = div3Y + gpxH * 0.36;
      const gpxValY = div3Y + gpxH * 0.56;
      const gpxValFz = Math.min(gpxH * 0.30, cardH * 0.038);
      const gpxItems = [
        [cols[0], "TOTAL DISTANCE", trackInfo.totalKm ? `${trackInfo.totalKm} km` : "--"],
        [cols[1], "PACE", trackInfo.spotPaceText || trackInfo.avgPaceText || "--"],
        [cols[2], "HEART RATE", trackInfo.spotHr != null ? `${trackInfo.spotHr} bpm` : "--"]
      ];
      gpxItems.forEach(([gx, glbl, gval]) => {
        ctx.fillStyle = pal.muted;
        ctx.font = `700 ${mLblFz.toFixed(1)}px ${FONT_SANS}`;
        ctx.fillText(glbl, gx, gpxLblY, colW * 0.94);
        ctx.fillStyle = pal.primary;
        ctx.font = `800 ${gpxValFz.toFixed(1)}px ${FONT_SANS}`;
        ctx.fillText(gval, gx, gpxValY, colW * 0.94);
      });
      ctx.restore();
    }

    // 5. FOOTER (strictly below div3Y / div4Y -> zero collision)
    const footTop = showGpx ? div4Y : div3Y;
    const footH = Math.max(10, cardY + cardH - footTop);
    const footCy = footTop + footH * 0.52;
    const footFz = Math.min(footH * 0.44, cardH * 0.029);
    applyHudShadow();
    ctx.fillStyle = pal.secondary;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.font = `800 ${footFz.toFixed(1)}px ${FONT_SANS}`;
    ctx.fillText("Wans Studio", xR, footCy);

    ctx.restore();
  }


  // ==================== 3B. OPUS SPLIT EDITORIAL META OVERLAY (PERSIS VIDEO RECAP DESKTOP!) ====================
  function resolveBaseStartEpochMs(clip, v2Json, trackInfo) {
    if (trackInfo?.clipStartMs != null && Number.isFinite(Number(trackInfo.clipStartMs))) {
      return Number(trackInfo.clipStartMs);
    }
    const rawIso = clip?.recorded_at || v2Json?.recorded_at || "";
    if (rawIso) {
      const ms = Date.parse(rawIso);
      if (Number.isFinite(ms)) return ms;
    }
    if (clip?.raw_meta?.comment?.t) {
      const tv = Number(clip.raw_meta.comment.t);
      if (Number.isFinite(tv) && tv > 0) return tv < 1e12 ? tv * 1000 : tv;
    }
    const dStr = String(v2Json?.date_local || clip?.event_date || "").trim();
    const tStr = String(clip?.captured_time || "").trim();
    const dm = dStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const tm = tStr.match(/^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);
    if (dm && tm) {
      const utcMs = Date.UTC(
        Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]),
        Number(tm[1]) - 7, Number(tm[2]), Number(tm[3] || 0)
      );
      if (Number.isFinite(utcMs)) return utcMs;
    }
    return null;
  }

  function formatEpochWibDateAndClock(epochMs) {
    const wib = new Date(epochMs + 7 * 3600000);
    if (!Number.isFinite(wib.getTime())) return { dateStr: "", timeStr: "" };
    const dd = String(wib.getUTCDate()).padStart(2, "0");
    const mm = String(wib.getUTCMonth() + 1).padStart(2, "0");
    const yyyy = wib.getUTCFullYear();
    const hh = String(wib.getUTCHours()).padStart(2, "0");
    const mi = String(wib.getUTCMinutes()).padStart(2, "0");
    const ss = String(wib.getUTCSeconds()).padStart(2, "0");
    return { dateStr: `${dd}/${mm}/${yyyy}`, timeStr: `${hh}:${mi}:${ss}` };
  }

  function formatPaceSecPerKm(secPerKm) {
    if (!Number.isFinite(secPerKm) || secPerKm < 120 || secPerKm > 1800) return "";
    const mins = Math.floor(secPerKm / 60);
    let secs = Math.round(secPerKm % 60);
    if (secs === 60) return `${mins + 1}:00 /km`;
    return `${mins}:${String(secs).padStart(2, "0")} /km`;
  }

  // Lookup realtime pace & koordinat bergerak tiap detik dari timelinePoints GPX/FIT (port lib.rs!)
  function sampleRealtimeGpxAtMs(timelinePoints, sampleMs) {
    if (!Array.isArray(timelinePoints) || timelinePoints.length < 2 || !Number.isFinite(sampleMs)) {
      return null;
    }
    const firstT = timelinePoints[0]?.timeMs;
    const lastT = timelinePoints[timelinePoints.length - 1]?.timeMs;
    if (!Number.isFinite(firstT) || !Number.isFinite(lastT)) return null;
    if (sampleMs < firstT - 60000 || sampleMs > lastT + 60000) return null;

    // Cari pasangan titik pengapit sampleMs
    let hi = timelinePoints.length - 1;
    let lo = 0;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (timelinePoints[mid].timeMs < sampleMs) lo = mid + 1;
      else hi = mid;
    }
    const idxB = clamp(lo, 1, timelinePoints.length - 1);
    const idxA = idxB - 1;
    const pA = timelinePoints[idxA];
    const pB = timelinePoints[idxB];
    const dtSpan = Math.max(1, pB.timeMs - pA.timeMs);
    const frac = clamp((sampleMs - pA.timeMs) / dtSpan, 0, 1);

    const lat = pA.lat + (pB.lat - pA.lat) * frac;
    const lon = pA.lon + (pB.lon - pA.lon) * frac;

    // Hitung realtime pace dengan jendela responsif ±4s -> ±8s -> ±15s (mirip lookup_gpx_pace_sec_per_km di lib.rs)
    let paceSec = null;
    for (const halfWinMs of [4000, 8000, 15000]) {
      let i0 = idxA;
      let i1 = idxB;
      while (i0 > 0 && sampleMs - timelinePoints[i0].timeMs < halfWinMs) i0 -= 1;
      while (i1 < timelinePoints.length - 1 && timelinePoints[i1].timeMs - sampleMs < halfWinMs) i1 += 1;
      const dDist = (timelinePoints[i1].cumDistM || 0) - (timelinePoints[i0].cumDistM || 0);
      const dTimeSec = (timelinePoints[i1].timeMs - timelinePoints[i0].timeMs) / 1000;
      if (dDist >= 10 && dTimeSec >= 2) {
        const p = dTimeSec / (dDist / 1000);
        if (p >= 120 && p <= 1800) {
          paceSec = p;
          break;
        }
      }
    }

    return { lat, lon, paceText: paceSec != null ? formatPaceSecPerKm(paceSec) : "" };
  }

  function resolveHeroClipCode(clip, v2Json) {
    const raw = String(clip?.clip_stem || v2Json?.stem || clip?.orig_name || clip?.file_name || "").trim();
    if (!raw) return "";
    const base = raw.split(/[\\/]/).pop().replace(/\.[a-z0-9]{2,5}$/i, "");
    const m = base.match(/^([A-Za-z]{1,6}[-_]?\d{3,8})/);
    if (m) return m[1].toUpperCase();
    return base.split(/[\s_]+/)[0].toUpperCase().slice(0, 14);
  }

  function drawRecapMetaIndicators(ctx, width, height, videoTimeSec, videoDurSec, win, clip, formObj, trackInfo, v2Json, opts = {}) {
    const showCode = opts.metaShowCode !== false;
    const showPace = Boolean(opts.metaShowPace);
    const showDate = Boolean(opts.metaShowDate);
    const showTime = opts.metaShowTime !== undefined ? Boolean(opts.metaShowTime) : showDate;
    const showBib = Boolean(opts.metaShowBib);
    const showCoord = Boolean(opts.metaShowCoord);
    if (!showCode && !showPace && !showDate && !showTime && !showBib && !showCoord) return false;

    const baseEpochMs = resolveBaseStartEpochMs(clip, v2Json, trackInfo);
    const curEpochMs = baseEpochMs != null ? baseEpochMs + Math.max(0, Number(videoTimeSec || 0)) * 1000 : null;
    const liveGpx = curEpochMs != null && Array.isArray(trackInfo?.timelinePoints)
      ? sampleRealtimeGpxAtMs(trackInfo.timelinePoints, curEpochMs)
      : null;

    const codeHero = showCode ? resolveHeroClipCode(clip, v2Json) : "";

    const line1Parts = [];
    if (showBib) {
      const rawBib = String(clip?.all_bibs || clip?.bib_code || "").trim();
      if (rawBib) {
        const firstBibs = rawBib.split(/[,\s/|]+/).filter(Boolean).slice(0, 2).join(" / ");
        if (firstBibs) line1Parts.push(`#${firstBibs}`);
      }
    }
    if (showDate || showTime) {
      if (curEpochMs != null) {
        const { dateStr, timeStr } = formatEpochWibDateAndClock(curEpochMs);
        if (showDate && dateStr) line1Parts.push(dateStr);
        if (showTime && timeStr) line1Parts.push(timeStr);
      } else {
        const dStr = String(v2Json?.date_local || clip?.event_date || "").trim();
        const tStr = String(clip?.captured_time || "").trim();
        if (showDate && dStr) line1Parts.push(dStr);
        if (showTime && tStr) line1Parts.push(tStr);
      }
    }
    if (showPace) {
      const rtPace = liveGpx?.paceText || String(trackInfo?.spotPaceText || trackInfo?.avgPaceText || "").trim();
      if (rtPace) {
        line1Parts.push(rtPace);
      } else if (formObj?.cadence_est != null && Number.isFinite(Number(formObj.cadence_est))) {
        line1Parts.push(`${Math.round(Number(formObj.cadence_est))} spm`);
      }
    }

    let line2Text = "";
    if (showCoord) {
      const lat = liveGpx?.lat != null
        ? liveGpx.lat
        : (clip?.lat != null ? Number(clip.lat) : (trackInfo?.lat != null ? Number(trackInfo.lat) : NaN));
      const lon = liveGpx?.lon != null
        ? liveGpx.lon
        : (clip?.lon != null ? Number(clip.lon) : (trackInfo?.lon != null ? Number(trackInfo.lon) : NaN));
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        line2Text = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
      }
    }

    if (!codeHero && line1Parts.length === 0 && !line2Text) return false;

    // Timing animasi masuk dari awal video (0.12s) dan keluar mulus sebelum Recap End-Card / akhir video (mirip video_1.mp4!)
    const effDur = Math.max(1.2, Number(videoDurSec || win?.effVidDur || 8));
    const hasEc = opts.includeEndCard !== false && formObj && win && win.ecDurVid >= 0.5;
    const tStart = 0.12;
    const tEnd = hasEc
      ? Math.max(tStart + 1.0, Math.min(effDur - 0.18, win.ecStartVid + 0.08))
      : Math.max(tStart + 1.0, effDur - 0.20);
    if (videoTimeSec < tStart - 0.02 || videoTimeSec > tEnd + 0.02) return false;

    const span = Math.max(0.7, tEnd - tStart);
    const inDur = clamp(span * 0.12, 0.30, 0.56);
    const outDur = clamp(span * 0.10, 0.26, 0.48);
    const shiftPx = Math.max(12, Math.round(Math.min(width, height) * 0.022));

    // Staggered slot timing ala StaggerSlotTiming di lib.rs desktop
    const slotAnim = (slotIdx) => {
      const delayIn = slotIdx * 0.085;
      const delayOut = (2 - slotIdx) * 0.065;
      const s0 = tStart + delayIn;
      const e0 = tEnd - delayOut;
      if (videoTimeSec <= s0 || videoTimeSec >= e0) {
        return { alpha: 0, pIn: 0, pOut: 1, shift: shiftPx };
      }
      const pIn = videoTimeSec < s0 + inDur ? easeInOutQuart((videoTimeSec - s0) / inDur) : 1;
      const pOut = videoTimeSec > e0 - outDur ? easeInOutQuart((videoTimeSec - (e0 - outDur)) / outDur) : 0;
      const alpha = clamp(pIn * (1 - pOut), 0, 1);
      const shift = (1 - pIn) * shiftPx - pOut * (shiftPx * 0.8);
      return { alpha, pIn, pOut, shift };
    };

    const stAcc = slotAnim(0);
    const stCode = slotAnim(1);
    const stInfo1 = slotAnim(1.6);
    const stInfo2 = slotAnim(2.1);
    if (stAcc.alpha < 0.01 && stCode.alpha < 0.01 && stInfo1.alpha < 0.01 && stInfo2.alpha < 0.01) {
      return false;
    }

    const mScale = clamp(Number(opts.metaScale ?? 1.0), 0.55, 1.60);
    const minDim = Math.min(width, height);
    const safeLeft = Math.round(width * 0.058);
    const safeRight = Math.round(width * 0.942);
    const safeBottomY = Math.round(height * 0.815);

    const codeFz = clamp(Math.round(minDim * 0.060 * mScale), 14, 118);
    const info1Fz = clamp(Math.round(minDim * 0.0210 * mScale), 8, 42);
    const info2Fz = clamp(Math.round(minDim * 0.0180 * mScale), 7.5, 36);
    const gapAccent = Math.max(8, Math.round(codeFz * 0.38));
    const gapLine = Math.max(5, Math.round(info1Fz * 0.55));

    const codeY = safeBottomY;
    const accentY = codeY - Math.round(codeFz * 0.58) - gapAccent * 0.52;
    const info2Y = safeBottomY + Math.round(codeFz * 0.08);
    const info1Y = line2Text ? info2Y - info2Fz - gapLine : safeBottomY;

    ctx.save();

    // 1. Ornamen Kotak + Garis Minimalis Editorial (flat bersih, tanpa efek neon/glow!)
    if (codeHero && stAcc.alpha > 0.01) {
      const sqSize = clamp(minDim * 0.011 * mScale, 4.0, 16.0) * stAcc.pIn * (1 - stAcc.pOut);
      const sqX = safeLeft;
      const sqY = accentY - sqSize * 0.5;
      const lineX0 = safeLeft + Math.max(9, Math.round(minDim * 0.022 * mScale));
      const lineMax = clamp(minDim * 0.132 * mScale, 36, 215);
      const lxStart = lineX0 + lineMax * stAcc.pOut;
      const lxEnd = lineX0 + lineMax * stAcc.pIn;
      const lineH = clamp(minDim * 0.0020 * mScale, 1.2, 2.8);

      ctx.save();
      ctx.globalAlpha = stAcc.alpha * 0.92;
      ctx.shadowColor = "rgba(0, 0, 0, 0.42)";
      ctx.shadowBlur = 2;
      ctx.shadowOffsetY = 1;
      if (sqSize > 0.8) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(sqX, sqY, sqSize, sqSize);
      }
      if (lxEnd > lxStart + 1) {
        ctx.strokeStyle = "rgba(255, 255, 255, 0.76)";
        ctx.lineWidth = lineH;
        ctx.lineCap = "butt";
        ctx.beginPath();
        ctx.moveTo(lxStart, accentY);
        ctx.lineTo(lxEnd, accentY);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 2. Kode File Hero Besar Kiri Bawah (tipografi bersih minimalis + glide halus)
    if (codeHero && stCode.alpha > 0.01) {
      ctx.save();
      ctx.globalAlpha = stCode.alpha * 0.97;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.font = `800 ${codeFz}px ${FONT_SANS}`;
      ctx.fillStyle = "#ffffff";
      ctx.shadowColor = "rgba(0, 0, 0, 0.56)";
      ctx.shadowBlur = 5;
      ctx.shadowOffsetY = 1.5;
      ctx.fillText(codeHero, safeLeft - stCode.shift * 0.85, codeY);
      ctx.restore();
    }

    // Hitung lebar maksimum sisi kanan agar tidak pernah bertabrakan dengan Kode File kiri
    const rightMaxW = codeHero ? Math.max(84, width * 0.56) : (safeRight - safeLeft);

    // 3. Info Tipis Baris 1 Kanan Bawah (#BIB · Tanggal · Jam Detik Berjalan · Realtime Pace)
    if (line1Parts.length > 0 && stInfo1.alpha > 0.01) {
      const txt1 = line1Parts.join("  ·  ");
      ctx.save();
      ctx.globalAlpha = stInfo1.alpha * 0.92;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.font = `600 ${info1Fz}px ${FONT_SANS}`;
      ctx.fillStyle = "#f8fafc";
      ctx.shadowColor = "rgba(0, 0, 0, 0.54)";
      ctx.shadowBlur = 4;
      ctx.shadowOffsetY = 1;
      ctx.fillText(txt1, safeRight, info1Y + stInfo1.shift * 0.75, rightMaxW);
      ctx.restore();
    }

    // 4. Info Tipis Baris 2 Kanan Bawah (Koordinat GPS Realtime / Video)
    if (line2Text && stInfo2.alpha > 0.01) {
      ctx.save();
      ctx.globalAlpha = stInfo2.alpha * 0.78;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.font = `500 ${info2Fz}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.fillStyle = "#e2e8f0";
      ctx.shadowColor = "rgba(0, 0, 0, 0.50)";
      ctx.shadowBlur = 4;
      ctx.shadowOffsetY = 1;
      ctx.fillText(line2Text, safeRight, info2Y + stInfo2.shift * 0.75, rightMaxW);
      ctx.restore();
    }

    ctx.restore();
    return true;
  }

  // ==================== 4. UNIFIED COMPOSITE FRAME DRAWER (LIVE PREVIEW === FFMPEG EXPORT) ====================
  function drawCompositeOverlayAtVideoTime(ctx, width, height, videoTimeSec, videoDurSec, v2Json, clip, formObj, trackInfo, opts = {}) {
    const syncMode = opts.syncMode || "auto";
    const offsetSec = Number(opts.offsetSec || 0);
    const mapped = v2Json
      ? mapVideoTimeToSourceSec(videoTimeSec, videoDurSec, v2Json, syncMode, offsetSec)
      : { srcTimeSec: videoTimeSec, scale: 1, isSlowmo: false };

    const win = computeTimelineWindows(v2Json, videoDurSec, syncMode, offsetSec, opts);
    let drewAnything = false;

    if (v2Json && opts.showSkeleton !== false) {
      const sk = drawTechSkeletonOverlay(ctx, width, height, v2Json, mapped.srcTimeSec, opts);
      if (sk) drewAnything = true;
    }

    if (opts.showHud && formObj) {
      drawCompactVideoHud(ctx, width, height, clip, formObj, trackInfo, opts.laserColor || v2Json?.style?.laser_color || "#22d3ee");
      drewAnything = true;
    }

    if (drawRecapMetaIndicators(ctx, width, height, videoTimeSec, videoDurSec, win, clip, formObj, trackInfo, v2Json, opts)) {
      drewAnything = true;
    }

    if (opts.includeEndCard !== false && formObj && win.ecDurVid >= 0.5) {
      if (videoTimeSec >= win.ecStartVid && videoTimeSec <= win.ecEndVid) {
        drawEndCardFrame(ctx, width, height, clip, formObj, trackInfo, {
          localT: videoTimeSec - win.ecStartVid,
          durationSec: win.ecDurVid,
          endCardTheme: opts.endCardTheme || v2Json?.end_card?.theme || "warna",
          endCardPanel: opts.endCardPanel || v2Json?.end_card?.panel || "panel",
          endCardScale: opts.endCardScale ?? v2Json?.end_card?.scale ?? 1.0,
          eventName: v2Json?.event_name || clip?.event_name || "",
          spotName: v2Json?.spot_name || clip?.spot_name || "",
          dateLabel: v2Json?.date_local || ""
        });
        drewAnything = true;
      }
    }

    return { mapped, win, drewAnything };
  }

  // ==================== 5. SAME-ORIGIN INLINE FFMPEG.WASM WORKER (ANTI-CORS + CACHE API) ====================
  let _ffmpegInstance = null;
  let _ffmpegLoadingPromise = null;
  let _ffmpegReady = false;
  let _ffmpegListeners = new Set();
  let _ffmpegLastStatus = { state: "idle", pct: 0, text: "Menunggu inisialisasi plugin FFmpeg...", loadedMb: 0, totalMb: 0 };

  function notifyFfmpegStatus(patch) {
    _ffmpegLastStatus = { ..._ffmpegLastStatus, ...patch };
    _ffmpegListeners.forEach((fn) => {
      try { fn(_ffmpegLastStatus); } catch {}
    });
  }

  function subscribeFfmpegStatus(fn) {
    if (typeof fn !== "function") return () => {};
    _ffmpegListeners.add(fn);
    try { fn(_ffmpegLastStatus); } catch {}
    return () => _ffmpegListeners.delete(fn);
  }

  function getFfmpegStatus() {
    return { ..._ffmpegLastStatus, ready: _ffmpegReady };
  }

  // Worker klasik same-origin (Blob URL) yang memuat langsung @ffmpeg/core UMD via importScripts
  // Bebas 100% dari error "Failed to construct 'Worker': Script at https://cdn.jsdelivr.net/... cannot be accessed from origin"
  function createSameOriginFfmpegWorkerClient() {
    const workerSource = [
      '"use strict";',
      'var core = null;',
      'self.onmessage = async function (ev) {',
      '  var msg = ev.data || {};',
      '  var id = msg.id;',
      '  var type = msg.type;',
      '  var payload = msg.payload || {};',
      '  try {',
      '    if (type === "load") {',
      '      var coreURL = payload.coreURL;',
      '      var wasmURL = payload.wasmURL;',
      '      self.importScripts(coreURL);',
      '      var factory = self.createFFmpegCore;',
      '      if (typeof factory !== "function") {',
      '        throw new Error("Factory createFFmpegCore tidak ditemukan di ffmpeg-core.js");',
      '      }',
      '      var hashCfg = btoa(JSON.stringify({ wasmURL: wasmURL, workerURL: "" }));',
      '      core = await factory({',
      '        mainScriptUrlOrBlob: coreURL + "#" + hashCfg,',
      '        locateFile: function (p) {',
      '          return String(p || "").indexOf(".wasm") !== -1 ? wasmURL : p;',
      '        }',
      '      });',
      '      if (typeof core.setLogger === "function") {',
      '        core.setLogger(function (d) {',
      '          self.postMessage({ type: "log", data: d });',
      '        });',
      '      }',
      '      if (typeof core.setProgress === "function") {',
      '        core.setProgress(function (d) {',
      '          self.postMessage({ type: "progress", data: d });',
      '        });',
      '      }',
      '      self.postMessage({ id: id, ok: true });',
      '      return;',
      '    }',
      '    if (!core) throw new Error("Mesin FFmpeg belum dimuat.");',
      '    if (type === "writeFile") {',
      '      var u8 = payload.data instanceof Uint8Array ? payload.data : new Uint8Array(payload.data);',
      '      core.FS.writeFile(payload.path, u8);',
      '      self.postMessage({ id: id, ok: true });',
      '      return;',
      '    }',
      '    if (type === "readFile") {',
      '      var raw = core.FS.readFile(payload.path);',
      '      var out = new Uint8Array(raw.byteLength);',
      '      out.set(raw);',
      '      self.postMessage({ id: id, ok: true, result: out }, [out.buffer]);',
      '      return;',
      '    }',
      '    if (type === "deleteFile") {',
      '      try { core.FS.unlink(payload.path); } catch (_e) {}',
      '      self.postMessage({ id: id, ok: true });',
      '      return;',
      '    }',
      '    if (type === "exec") {',
      '      var args = Array.isArray(payload.args) ? payload.args : [];',
      '      if (typeof core.setTimeout === "function") core.setTimeout(-1);',
      '      var exitCode = 0;',
      '      try {',
      '        var r = core.exec.apply(core, args);',
      '        if (typeof core.ret === "number") exitCode = core.ret;',
      '        else if (typeof r === "number") exitCode = r;',
      '      } catch (ex) {',
      '        if (ex && ex.name === "ExitStatus" && typeof ex.status === "number") {',
      '          exitCode = ex.status;',
      '        } else {',
      '          throw ex;',
      '        }',
      '      } finally {',
      '        if (typeof core.reset === "function") {',
      '          try { core.reset(); } catch (_r) {}',
      '        }',
      '      }',
      '      self.postMessage({ id: id, ok: true, result: exitCode });',
      '      return;',
      '    }',
      '    throw new Error("Perintah worker tidak dikenal: " + type);',
      '  } catch (err) {',
      '    self.postMessage({ id: id, ok: false, error: (err && err.message) ? err.message : String(err) });',
      '  }',
      '};'
    ].join("\n");

    const workerBlobUrl = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
    const worker = new Worker(workerBlobUrl);
    let nextId = 1;
    const pending = new Map();
    const progressHandlers = new Set();
    const logHandlers = new Set();
    let recentErrorLogs = [];

    worker.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.type === "progress") {
        progressHandlers.forEach((fn) => {
          try { fn(msg.data || {}); } catch {}
        });
        return;
      }
      if (msg.type === "log") {
        const line = String(msg.data?.message || "").trim();
        if (line) {
          recentErrorLogs.push(line);
          if (recentErrorLogs.length > 12) recentErrorLogs.shift();
        }
        logHandlers.forEach((fn) => {
          try { fn(msg.data || {}); } catch {}
        });
        return;
      }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error || "Kesalahan di worker FFmpeg."));
    };

    worker.onerror = (errEv) => {
      const errMsg = errEv?.message || "Worker FFmpeg mengalami error tak terduga.";
      pending.forEach((p) => p.reject(new Error(errMsg)));
      pending.clear();
    };

    const call = (type, payload, transferables = []) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        try {
          worker.postMessage({ id, type, payload }, transferables);
        } catch (err) {
          pending.delete(id);
          reject(err);
        }
      });

    return {
      load: ({ coreURL, wasmURL }) => call("load", { coreURL, wasmURL }),
      writeFile: (path, data) => {
        const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
        const canTransfer = u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength;
        return call("writeFile", { path, data: u8 }, canTransfer ? [u8.buffer] : []);
      },
      readFile: (path) => call("readFile", { path }),
      deleteFile: (path) => call("deleteFile", { path }),
      exec: async (args) => {
        recentErrorLogs = [];
        const code = await call("exec", { args });
        if (typeof code === "number" && code !== 0) {
          const tail = recentErrorLogs.slice(-2).join(" | ");
          throw new Error(`FFmpeg keluar dengan kode ${code}${tail ? `: ${tail}` : ""}`);
        }
        return code;
      },
      on: (evt, fn) => {
        if (evt === "progress") progressHandlers.add(fn);
        else if (evt === "log") logHandlers.add(fn);
      },
      off: (evt, fn) => {
        if (evt === "progress") progressHandlers.delete(fn);
        else if (evt === "log") logHandlers.delete(fn);
      },
      terminate: () => {
        pending.forEach((p) => p.reject(new Error("Render dibatalkan.")));
        pending.clear();
        try { worker.terminate(); } catch {}
        try { URL.revokeObjectURL(workerBlobUrl); } catch {}
      }
    };
  }

  async function fetchBlobUrlWithProgress(url, mimeType, onBytes) {
    const cacheName = "wans-ffmpeg-core-v1";
    let resp = null;
    let fromCache = false;

    if (typeof caches !== "undefined" && caches && typeof caches.open === "function") {
      try {
        const cache = await caches.open(cacheName);
        const hit = await cache.match(url);
        if (hit && hit.ok) {
          resp = hit;
          fromCache = true;
        }
      } catch {}
    }

    if (!resp) {
      resp = await fetch(url, { mode: "cors" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} saat mengunduh ${url}`);
    }

    const total = Number(resp.headers.get("content-length") || 0);
    let blob;
    if (!resp.body || typeof resp.body.getReader !== "function") {
      const buf = await resp.arrayBuffer();
      if (typeof onBytes === "function") onBytes(buf.byteLength, buf.byteLength, fromCache);
      blob = new Blob([buf], { type: mimeType });
    } else {
      const reader = resp.body.getReader();
      const chunks = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          if (typeof onBytes === "function") {
            onBytes(received, total || Math.max(received, 31_000_000), fromCache);
          }
        }
      }
      blob = new Blob(chunks, { type: mimeType });
    }

    // Simpan ke Cache API browser agar kunjungan berikutnya langsung siap offline (< 0.5 dtk)!
    if (!fromCache && typeof caches !== "undefined" && caches && typeof caches.open === "function") {
      try {
        const cache = await caches.open(cacheName);
        await cache.put(url, new Response(blob, { headers: { "Content-Type": mimeType } }));
      } catch {}
    }

    return URL.createObjectURL(blob);
  }

  async function ensureFfmpegWasmReady(onProgress = null) {
    if (_ffmpegInstance && _ffmpegReady) {
      const st = { state: "ready", pct: 100, text: "FFmpeg Siap" };
      notifyFfmpegStatus(st);
      if (typeof onProgress === "function") onProgress(100, st.text, _ffmpegLastStatus);
      return _ffmpegInstance;
    }

    const unsub = typeof onProgress === "function"
      ? subscribeFfmpegStatus((st) => onProgress(st.pct, st.text, st))
      : null;

    if (_ffmpegLoadingPromise) {
      try {
        return await _ffmpegLoadingPromise;
      } finally {
        if (unsub) unsub();
      }
    }

    _ffmpegLoadingPromise = (async () => {
      notifyFfmpegStatus({ state: "loading", pct: 8, text: "Menyiapkan Core FFmpeg...", loadedMb: 0, totalMb: 31.5 });

      const coreCdns = [
        "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd",
        "https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd"
      ];

      let coreBlobUrl = null;
      let wasmBlobUrl = null;
      let loadedCore = false;
      let lastErr = null;

      for (const base of coreCdns) {
        try {
          coreBlobUrl = await fetchBlobUrlWithProgress(`${base}/ffmpeg-core.js`, "text/javascript", () => {});
          notifyFfmpegStatus({ state: "loading", pct: 18, text: "Mengunduh Mesin Video WASM..." });
          wasmBlobUrl = await fetchBlobUrlWithProgress(`${base}/ffmpeg-core.wasm`, "application/wasm", (rec, tot, fromCache) => {
            const frac = clamp(rec / Math.max(1, tot), 0, 1);
            const pct = Math.round(18 + frac * 72);
            const recMb = (rec / (1024 * 1024)).toFixed(1);
            const totMb = (tot / (1024 * 1024)).toFixed(1);
            notifyFfmpegStatus({
              state: "loading",
              pct,
              loadedMb: Number(recMb),
              totalMb: Number(totMb),
              text: fromCache
                ? `Memuat Mesin FFmpeg dari Cache (${recMb} MB)...`
                : `Mengunduh Mesin FFmpeg WASM (${recMb} / ${totMb} MB)...`
            });
          });
          loadedCore = true;
          break;
        } catch (e) {
          lastErr = e;
          if (coreBlobUrl) { try { URL.revokeObjectURL(coreBlobUrl); } catch {} coreBlobUrl = null; }
          if (wasmBlobUrl) { try { URL.revokeObjectURL(wasmBlobUrl); } catch {} wasmBlobUrl = null; }
        }
      }
      if (!loadedCore) throw lastErr || new Error("Gagal mengunduh file core FFmpeg.wasm.");

      notifyFfmpegStatus({ state: "loading", pct: 94, text: "Menginisialisasi Worker FFmpeg Lokal..." });
      const ff = createSameOriginFfmpegWorkerClient();
      try {
        await ff.load({
          coreURL: coreBlobUrl,
          wasmURL: wasmBlobUrl
        });
      } catch (loadErr) {
        try { ff.terminate(); } catch {}
        throw loadErr;
      }

      _ffmpegInstance = ff;
      _ffmpegReady = true;
      notifyFfmpegStatus({ state: "ready", pct: 100, text: "FFmpeg Siap" });
      return ff;
    })().catch((err) => {
      _ffmpegLoadingPromise = null;
      _ffmpegReady = false;
      notifyFfmpegStatus({ state: "error", pct: 0, text: err?.message || "Gagal memuat plugin FFmpeg." });
      throw err;
    });

    try {
      return await _ffmpegLoadingPromise;
    } finally {
      if (unsub) unsub();
    }
  }

  // ==================== 6. TRUE ANIMATED FFMPEG.WASM RENDERER (FULL-RES CRISP + MULTI-FPS) ====================
  async function renderSkeletonVideoWithFfmpeg(videoEl, localFile, v2Json, clip, formObj, trackInfo, opts = {}, onProgress = null) {
    if (!localFile && (!videoEl || !videoEl.src)) {
      throw new Error("Unggah video offline terlebih dahulu sebelum merender.");
    }

    const maxBytes = Number(opts.maxInputBytes || 260 * 1024 * 1024);
    let cancelled = false;
    let activeFf = null;

    const cancelHandle = {
      cancel: () => {
        cancelled = true;
        if (activeFf) {
          try { activeFf.terminate(); } catch {}
          _ffmpegInstance = null;
          _ffmpegLoadingPromise = null;
          _ffmpegReady = false;
          notifyFfmpegStatus({ state: "idle", pct: 0, text: "Render dibatalkan — plugin akan dimuat ulang saat dibutuhkan." });
        }
      }
    };
    if (typeof opts.onRegisterCancel === "function") {
      opts.onRegisterCancel(cancelHandle);
    }

    const report = (pct, txt) => {
      if (typeof onProgress === "function") onProgress(clamp(Math.round(pct), 1, 100), txt);
    };

    // 1. Pastikan FFmpeg.wasm sudah siap
    report(4, "Menyiapkan render...");
    const ff = await ensureFfmpegWasmReady((pct, txt) => {
      report(Math.min(18, Math.round(pct * 0.18)), txt);
    });
    activeFf = ff;
    if (cancelled) throw new Error("Render dibatalkan.");

    // 2. Baca file video lokal langsung ke memori (dengan fallback aman dari videoEl.src jika handle file Android kadaluarsa)
    report(20, "Membaca file video...");
    let videoBuf = null;
    if (localFile && typeof localFile.arrayBuffer === "function") {
      if (localFile.size > maxBytes) {
        throw new Error(`Ukuran video (${Math.round(localFile.size / 1048576)} MB) melebihi batas aman memori browser (${Math.round(maxBytes / 1048576)} MB).`);
      }
      try {
        const rawAb = await localFile.arrayBuffer();
        if (rawAb && rawAb.byteLength > 0) videoBuf = new Uint8Array(rawAb);
      } catch {}
    }
    if (!videoBuf && videoEl && videoEl.src) {
      const vResp = await fetch(videoEl.src);
      if (!vResp.ok) throw new Error(`Gagal membaca sumber video (HTTP ${vResp.status}).`);
      videoBuf = new Uint8Array(await vResp.arrayBuffer());
    }
    if (!videoBuf || videoBuf.byteLength === 0) {
      throw new Error("File video tidak dapat dibaca ulang. Silakan pilih ulang video.");
    }
    if (cancelled) throw new Error("Render dibatalkan.");

    const makeEven = (n) => Math.max(64, Math.floor(Number(n || 720) / 2) * 2);
    const vw = makeEven(videoEl?.videoWidth || 1080);
    const vh = makeEven(videoEl?.videoHeight || 1920);
    const isLandscape = vw > vh;
    const renderRes = String(opts.renderRes || "1080p").toLowerCase();

    let outW = vw;
    let outH = vh;
    let needVideoScale = false;
    if (renderRes !== "original") {
      const shortEdge = renderRes === "480p" ? 480 : (renderRes === "720p" ? 720 : 1080);
      const curShort = Math.min(vw, vh);
      if (curShort !== shortEdge) {
        const ratio = shortEdge / Math.max(1, curShort);
        outW = makeEven(Math.round(vw * ratio));
        outH = makeEven(Math.round(vh * ratio));
        needVideoScale = (outW !== vw || outH !== vh);
      }
    }

    const reqFpsRaw = String(opts.fps ?? "30").toLowerCase();
    const keepSourceFps = reqFpsRaw === "source" || reqFpsRaw === "original" || reqFpsRaw === "0";
    const outFpsNum = keepSourceFps ? 30 : clamp(Number(reqFpsRaw) || 30, 15, 60);
    const videoDur = Math.max(0.5, Number(videoEl?.duration || v2Json?.duration_sec || 8));

    // 3. Hitung jendela waktu aktif overlay
    const win = computeTimelineWindows(v2Json, videoDur, opts.syncMode || "auto", opts.offsetSec || 0, opts);
    const hasSkel = Boolean(v2Json && opts.showSkeleton !== false);
    const hasEc = Boolean(formObj && opts.includeEndCard !== false && win.ecDurVid >= 0.5);
    const hasHud = Boolean(formObj && opts.showHud);

    let ovStart = 0;
    let ovEnd = videoDur;
    if (!hasHud) {
      if (hasSkel && hasEc) {
        ovStart = Math.max(0, Math.min(win.skStartVid, win.ecStartVid) - 0.05);
        ovEnd = Math.min(videoDur, Math.max(win.skEndVid, win.ecEndVid) + 0.05);
      } else if (hasSkel) {
        ovStart = Math.max(0, win.skStartVid - 0.05);
        ovEnd = Math.min(videoDur, win.skEndVid + 0.05);
      } else if (hasEc) {
        ovStart = Math.max(0, win.ecStartVid - 0.05);
        ovEnd = Math.min(videoDur, win.ecEndVid + 0.05);
      }
    }

    const activeSpan = Math.max(0.2, ovEnd - ovStart);

    // 1:1 FULL RESOLUTION OVERLAY (maks 1080px sisi pendek bila video 4K agar RAM aman & teks 100% tajam tanpa blur!)
    let ovW = outW;
    let ovH = outH;
    const ovShort = Math.min(ovW, ovH);
    if (ovShort > 1080) {
      const ovRatio = 1080 / ovShort;
      ovW = makeEven(Math.round(ovW * ovRatio));
      ovH = makeEven(Math.round(ovH * ovRatio));
    }
    const needOvScale = (ovW !== outW || ovH !== outH);

    // FPS overlay mulus (maks 560 frame PNG transparan, dengan reuse otomatis untuk frame hold Recap!)
    const maxOvFrames = 560;
    let ovFps = Math.min(keepSourceFps ? 24 : outFpsNum, 24);
    if (activeSpan * ovFps > maxOvFrames) {
      ovFps = Math.max(12, Math.floor(maxOvFrames / activeSpan));
    }
    const totalOvFrames = Math.max(2, Math.min(maxOvFrames, Math.ceil(activeSpan * ovFps) + 1));

    const inputName = "in_vid.mp4";
    const outName = "out_wans.mp4";
    try { await ff.deleteFile(outName); } catch {}
    try { await ff.deleteFile(inputName); } catch {}
    await ff.writeFile(inputName, videoBuf);
    videoBuf = null;

    const ovCanvas = document.createElement("canvas");
    ovCanvas.width = ovW;
    ovCanvas.height = ovH;
    const ovCtx = ovCanvas.getContext("2d");

    const writtenFiles = [inputName];
    const pad5 = (n) => String(n).padStart(5, "0");

    // Pre-hitung batas static hold Recap Card agar frame identik bisa di-reuse (lebih cepat & hemat CPU!)
    const ecAnimEndT = win.ecStartVid + Math.min(1.42, win.ecDurVid * 0.65);
    const ecFadeOutStartT = win.ecEndVid - Math.max(0.28, win.ecDurVid * 0.16);
    let cachedStaticHoldPng = null;

    try {
      // 4. Render urutan PNG transparan FULL-RES tajam (Skeleton + Laser Wipe + Recap Form!)
      for (let i = 0; i < totalOvFrames; i += 1) {
        if (cancelled) throw new Error("Render dibatalkan.");
        const tVid = ovStart + i / ovFps;
        const inStaticRecapHold =
          hasEc &&
          !hasHud &&
          tVid > win.skEndVid + 0.05 &&
          tVid >= ecAnimEndT &&
          tVid <= ecFadeOutStartT;

        const fname = `ov_${pad5(i + 1)}.png`;
        if (inStaticRecapHold && cachedStaticHoldPng) {
          await ff.writeFile(fname, new Uint8Array(cachedStaticHoldPng));
          writtenFiles.push(fname);
        } else {
          ovCtx.clearRect(0, 0, ovW, ovH);
          drawCompositeOverlayAtVideoTime(ovCtx, ovW, ovH, tVid, videoDur, v2Json, clip, formObj, trackInfo, opts);
          const pngBlob = await new Promise((resolve) => ovCanvas.toBlob(resolve, "image/png"));
          if (pngBlob) {
            const bytes = new Uint8Array(await pngBlob.arrayBuffer());
            if (inStaticRecapHold) {
              cachedStaticHoldPng = new Uint8Array(bytes);
            }
            await ff.writeFile(fname, bytes);
            writtenFiles.push(fname);
          }
        }

        if (i % 6 === 0 || i === totalOvFrames - 1) {
          const frac = (i + 1) / totalOvFrames;
          report(22 + frac * 34, `Menyiapkan animasi (${i + 1}/${totalOvFrames} frame)...`);
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      cachedStaticHoldPng = null;

      if (cancelled) throw new Error("Render dibatalkan.");

      // 5. Encoding FFmpeg.wasm dengan kualitas tajam (-y wajib agar render ulang tidak pernah macet!)
      report(58, "Merender video...");
      const onFfProgress = ({ progress }) => {
        if (cancelled) return;
        const p = clamp(Number(progress || 0), 0, 1);
        report(58 + p * 38, "Merender video...");
      };
      if (typeof ff.on === "function") {
        try { ff.on("progress", onFfProgress); } catch {}
      }

      const crf = opts.mixQuality === "high" ? "19" : (opts.mixQuality === "compact" ? "26" : "22");
      const vBaseFilters = [];
      if (needVideoScale) {
        vBaseFilters.push(`scale=${outW}:${outH}:flags=lanczos`);
      }
      vBaseFilters.push("setsar=1");
      if (!keepSourceFps) {
        vBaseFilters.push(`fps=${outFpsNum}`);
      }
      vBaseFilters.push("format=yuv420p");

      const vOvFilters = [];
      if (needOvScale) {
        vOvFilters.push(`scale=${outW}:${outH}:flags=lanczos`);
      }
      vOvFilters.push("format=yuva420p");
      vOvFilters.push(`setpts=PTS-STARTPTS+${ovStart.toFixed(3)}/TB`);

      const filterComplex = [
        `[0:v]${vBaseFilters.join(",")}[vbase]`,
        `[1:v]${vOvFilters.join(",")}[vov]`,
        `[vbase][vov]overlay=0:0:enable='between(t,${ovStart.toFixed(3)},${ovEnd.toFixed(3)})':eof_action=pass:shortest=0,format=yuv420p[vout]`
      ].join(";");

      const baseArgs = [
        "-y",
        "-i", inputName,
        "-framerate", String(ovFps),
        "-i", "ov_%05d.png",
        "-filter_complex", filterComplex,
        "-map", "[vout]",
        "-map", "0:a?"
      ];

      try {
        await ff.exec([
          ...baseArgs,
          "-c:v", "libx264",
          "-preset", "superfast",
          "-crf", crf,
          "-pix_fmt", "yuv420p",
          "-c:a", "copy",
          "-movflags", "+faststart",
          outName
        ]);
      } catch {
        if (cancelled) throw new Error("Render dibatalkan.");
        try {
          await ff.exec([
            ...baseArgs,
            "-c:v", "libx264",
            "-preset", "ultrafast",
            "-crf", crf,
            "-pix_fmt", "yuv420p",
            "-an",
            "-movflags", "+faststart",
            outName
          ]);
        } catch {
          await ff.exec([
            ...baseArgs,
            "-c:v", "mpeg4",
            "-q:v", "3",
            "-an",
            outName
          ]);
        }
      } finally {
        if (typeof ff.off === "function") {
          try { ff.off("progress", onFfProgress); } catch {}
        }
      }

      if (cancelled) throw new Error("Render dibatalkan.");

      report(97, "Menyusun file video...");
      const outData = await ff.readFile(outName);
      const blob = new Blob([outData.buffer], { type: "video/mp4" });

      report(100, "Selesai! Video siap disimpan.");
      return {
        blob,
        ext: "mp4",
        outWidth: outW,
        outHeight: outH,
        overlayFrames: totalOvFrames
      };
    } finally {
      cachedStaticHoldPng = null;
      ovCanvas.width = 0;
      ovCanvas.height = 0;
      if (!cancelled) {
        try { await ff.deleteFile(outName); } catch {}
        for (const fn of writtenFiles) {
          try { await ff.deleteFile(fn); } catch {}
        }
      }
    }
  }


  // ==================== 7. HARDWARE WEBCODECS API ENGINE (1080p 60fps GPU + ~150 KB!) ====================
  let _webCodecsLibsReady = false;
  let _webCodecsLibsPromise = null;

  function isWebCodecsSupported() {
    return (
      typeof VideoDecoder === "function" &&
      typeof VideoEncoder === "function" &&
      typeof EncodedVideoChunk === "function" &&
      typeof VideoFrame === "function"
    );
  }

  function loadScriptOnce(url) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${url}"]`);
      if (existing && existing.dataset.loaded === "1") {
        resolve();
        return;
      }
      const s = document.createElement("script");
      s.src = url;
      s.async = true;
      s.crossOrigin = "anonymous";
      s.onload = () => {
        s.dataset.loaded = "1";
        resolve();
      };
      s.onerror = () => reject(new Error(`Gagal memuat modul ${url}`));
      document.head.appendChild(s);
    });
  }

  async function ensureWebCodecsLibsReady(onProgress = null) {
    if (!isWebCodecsSupported()) {
      throw new Error("Browser ini belum mendukung WebCodecs API.");
    }
    if (_webCodecsLibsReady && global.MP4Box && global.Mp4Muxer) {
      const st = { state: "ready", pct: 100, text: "WebCodecs GPU Siap", engine: "webcodecs" };
      notifyFfmpegStatus(st);
      if (typeof onProgress === "function") onProgress(100, st.text, st);
      return true;
    }
    if (_webCodecsLibsPromise) return _webCodecsLibsPromise;

    _webCodecsLibsPromise = (async () => {
      notifyFfmpegStatus({ state: "loading", pct: 15, text: "Memuat modul MP4 Demuxer (~90 KB)...", engine: "webcodecs" });
      const mp4boxUrls = [
        "https://cdn.jsdelivr.net/npm/mp4box@0.5.2/dist/mp4box.all.min.js",
        "https://unpkg.com/mp4box@0.5.2/dist/mp4box.all.min.js"
      ];
      let okBox = false;
      for (const u of mp4boxUrls) {
        try { await loadScriptOnce(u); if (global.MP4Box) { okBox = true; break; } } catch {}
      }
      if (!okBox || !global.MP4Box) throw new Error("Gagal memuat MP4Box demuxer.");

      notifyFfmpegStatus({ state: "loading", pct: 60, text: "Memuat modul MP4 Muxer (~55 KB)...", engine: "webcodecs" });
      const muxerUrls = [
        "https://cdn.jsdelivr.net/npm/mp4-muxer@5.1.3/build/mp4-muxer.min.js",
        "https://unpkg.com/mp4-muxer@5.1.3/build/mp4-muxer.min.js"
      ];
      let okMux = false;
      for (const u of muxerUrls) {
        try { await loadScriptOnce(u); if (global.Mp4Muxer) { okMux = true; break; } } catch {}
      }
      if (!okMux || !global.Mp4Muxer) throw new Error("Gagal memuat MP4-Muxer.");

      _webCodecsLibsReady = true;
      notifyFfmpegStatus({ state: "ready", pct: 100, text: "WebCodecs GPU Siap", engine: "webcodecs" });
      return true;
    })().catch((err) => {
      _webCodecsLibsPromise = null;
      _webCodecsLibsReady = false;
      throw err;
    });

    return _webCodecsLibsPromise;
  }

  async function ensureActiveEngineReady(engineMode = "auto", onProgress = null) {
    const mode = String(engineMode || "auto").toLowerCase();
    if (mode !== "ffmpeg" && isWebCodecsSupported()) {
      try {
        await ensureWebCodecsLibsReady(onProgress);
        return "webcodecs";
      } catch (e) {
        if (mode === "webcodecs") {
          notifyFfmpegStatus({ state: "error", pct: 0, text: e?.message || "WebCodecs gagal dimuat.", engine: "webcodecs" });
          throw e;
        }
      }
    }
    await ensureFfmpegWasmReady(onProgress);
    return "ffmpeg";
  }

  // Ekstrak box deskripsi codec (avcC / hvcC / vpcC / av1C) dari MP4Box track
  function extractMp4BoxCodecDescription(mp4File, trackId) {
    try {
      const trak = mp4File.getTrackById(trackId);
      const entries = trak?.mdia?.minf?.stbl?.stsd?.entries || [];
      for (const entry of entries) {
        const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
        if (box && typeof box.write === "function" && global.DataStream) {
          const stream = new global.DataStream(undefined, 0, global.DataStream.BIG_ENDIAN);
          box.write(stream);
          return new Uint8Array(stream.buffer, 8);
        }
      }
    } catch {}
    return undefined;
  }

  function extractMp4TrackRotationDeg(track) {
    const m = track?.matrix;
    if (!Array.isArray(m) || m.length < 6) return 0;
    const a = Number(m[0]) / 65536;
    const b = Number(m[1]) / 65536;
    const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
    const norm = ((deg % 360) + 360) % 360;
    if (norm === 90 || norm === 180 || norm === 270) return norm;
    return 0;
  }

  async function pickBestHardwareAvcEncoderConfig(width, height, fps, bitrate) {
    const codecs = [
      "avc1.640033", // High L5.1 (1080p60+ / 4K)
      "avc1.64002a", // High L4.2 (1080p60)
      "avc1.4d002a", // Main L4.2
      "avc1.42002a", // Baseline L4.2
      "avc1.42E01F"  // Baseline L3.1 fallback
    ];
    for (const hw of ["prefer-hardware", "no-preference"]) {
      for (const codec of codecs) {
        const cfg = {
          codec,
          width,
          height,
          bitrate,
          framerate: fps,
          hardwareAcceleration: hw,
          avc: { format: "avc" }
        };
        try {
          const sup = await VideoEncoder.isConfigSupported(cfg);
          if (sup?.supported) return sup.config || cfg;
        } catch {}
      }
    }
    throw new Error("Hardware/Browser H.264 VideoEncoder tidak tersedia di perangkat ini.");
  }

  // Demux local MP4/MOV file into video & audio sample arrays via MP4Box
  function demuxLocalMp4File(arrayBuffer) {
    return new Promise((resolve, reject) => {
      const mp4boxfile = global.MP4Box.createFile();
      let videoTrack = null;
      let audioTrack = null;
      let videoDesc = undefined;
      const videoSamples = [];
      const audioSamples = [];
      let readyFired = false;

      mp4boxfile.onError = (e) => reject(new Error(`MP4 demux error: ${e}`));
      mp4boxfile.onReady = (info) => {
        readyFired = true;
        videoTrack = (info.videoTracks || [])[0] || null;
        audioTrack = (info.audioTracks || [])[0] || null;
        if (!videoTrack) {
          reject(new Error("Track video MP4 tidak ditemukan."));
          return;
        }
        videoDesc = extractMp4BoxCodecDescription(mp4boxfile, videoTrack.id);
        mp4boxfile.setExtractionOptions(videoTrack.id, "video", { nbSamples: 100000 });
        if (audioTrack) {
          mp4boxfile.setExtractionOptions(audioTrack.id, "audio", { nbSamples: 200000 });
        }
        mp4boxfile.start();
      };

      mp4boxfile.onSamples = (_id, user, samples) => {
        if (user === "video") {
          for (const s of samples) {
            videoSamples.push({
              data: new Uint8Array(s.data),
              isSync: Boolean(s.is_sync),
              timestampUs: Math.round((s.cts * 1_000_000) / s.timescale),
              durationUs: Math.max(1, Math.round((s.duration * 1_000_000) / s.timescale))
            });
          }
        } else if (user === "audio") {
          for (const s of samples) {
            audioSamples.push({
              data: new Uint8Array(s.data),
              timestampUs: Math.round((s.cts * 1_000_000) / s.timescale),
              durationUs: Math.max(1, Math.round((s.duration * 1_000_000) / s.timescale))
            });
          }
        }
      };

      try {
        const ab = arrayBuffer.slice(0);
        ab.fileStart = 0;
        mp4boxfile.appendBuffer(ab);
        mp4boxfile.flush();
      } catch (err) {
        reject(new Error(`Format file bukan MP4/MOV standar: ${err?.message || err}`));
        return;
      }

      setTimeout(() => {
        if (!readyFired || !videoTrack || videoSamples.length === 0) {
          reject(new Error("Gagal mengekstrak frame MP4 (format mungkin tidak didukung WebCodecs)."));
          return;
        }
        resolve({ videoTrack, audioTrack, videoDesc, videoSamples, audioSamples });
      }, 25);
    });
  }

  async function renderSkeletonVideoWithWebCodecs(videoEl, localFile, v2Json, clip, formObj, trackInfo, opts = {}, onProgress = null) {
    if (!localFile && (!videoEl || !videoEl.src)) {
      throw new Error("Unggah video offline terlebih dahulu sebelum merender.");
    }
    let cancelled = false;
    let decoder = null;
    let encoder = null;
    const cancelHandle = {
      cancel: () => {
        cancelled = true;
        try { if (decoder && decoder.state !== "closed") decoder.close(); } catch {}
        try { if (encoder && encoder.state !== "closed") encoder.close(); } catch {}
      }
    };
    if (typeof opts.onRegisterCancel === "function") {
      opts.onRegisterCancel(cancelHandle);
    }

    const report = (pct, txt) => {
      if (typeof onProgress === "function") onProgress(clamp(Math.round(pct), 1, 100), txt);
    };

    report(4, "Menyiapkan render...");
    await ensureWebCodecsLibsReady();
    if (cancelled) throw new Error("Render dibatalkan.");

    report(8, "Membaca file video...");
    let ab = null;
    if (localFile && typeof localFile.arrayBuffer === "function") {
      try {
        const tmpAb = await localFile.arrayBuffer();
        if (tmpAb && tmpAb.byteLength > 0) ab = tmpAb;
      } catch {}
    }
    if (!ab && videoEl && videoEl.src) {
      const r = await fetch(videoEl.src);
      if (!r.ok) throw new Error(`Gagal memuat video lokal (HTTP ${r.status}).`);
      ab = await r.arrayBuffer();
    }
    if (!ab || ab.byteLength === 0) {
      throw new Error("File video tidak dapat dibaca ulang. Silakan pilih ulang video.");
    }
    if (cancelled) throw new Error("Render dibatalkan.");

    const { videoTrack, audioTrack, videoDesc, videoSamples, audioSamples } = await demuxLocalMp4File(ab);
    ab = null;
    if (cancelled) throw new Error("Render dibatalkan.");

    const rotDeg = extractMp4TrackRotationDeg(videoTrack);
    const makeEven = (n) => Math.max(64, Math.floor(Number(n || 720) / 2) * 2);
    const rawW = Number(videoTrack.video?.width || videoTrack.track_width || videoEl?.videoWidth || 1080);
    const rawH = Number(videoTrack.video?.height || videoTrack.track_height || videoEl?.videoHeight || 1920);
    const dispW = makeEven((rotDeg === 90 || rotDeg === 270) ? rawH : rawW);
    const dispH = makeEven((rotDeg === 90 || rotDeg === 270) ? rawW : rawH);

    const renderRes = String(opts.renderRes || "1080p").toLowerCase();
    let outW = dispW;
    let outH = dispH;
    if (renderRes !== "original") {
      const shortEdge = renderRes === "480p" ? 480 : (renderRes === "720p" ? 720 : 1080);
      const curShort = Math.min(dispW, dispH);
      if (curShort !== shortEdge) {
        const ratio = shortEdge / Math.max(1, curShort);
        outW = makeEven(Math.round(dispW * ratio));
        outH = makeEven(Math.round(dispH * ratio));
      }
    }

    const srcDurSec = Math.max(
      0.5,
      Number(videoEl?.duration || (videoTrack.duration && videoTrack.timescale ? videoTrack.duration / videoTrack.timescale : 0) || v2Json?.duration_sec || 8)
    );
    const srcFpsEst = clamp(Math.round(videoSamples.length / Math.max(0.2, srcDurSec)), 15, 120);
    const reqFpsRaw = String(opts.fps ?? "30").toLowerCase();
    const keepSourceFps = reqFpsRaw === "source" || reqFpsRaw === "original" || reqFpsRaw === "0";
    const targetFps = keepSourceFps ? srcFpsEst : clamp(Number(reqFpsRaw) || 30, 15, 60);

    // Hitung bitrate proporsional tajam untuk 1080p 60fps / 30fps / 720p
    const pixelRatio = (outW * outH) / (1080 * 1920);
    const fpsRatio = targetFps / 30;
    const qualMult = opts.mixQuality === "high" ? 12_500_000 : (opts.mixQuality === "compact" ? 5_200_000 : 8_800_000);
    const targetBitrate = Math.round(clamp(qualMult * Math.pow(pixelRatio, 0.85) * Math.pow(fpsRatio, 0.72), 2_200_000, 22_000_000));

    // Verifikasi dukungan VideoDecoder untuk codec sumber
    const decConfig = {
      codec: videoTrack.codec,
      codedWidth: rawW,
      codedHeight: rawH,
      hardwareAcceleration: "prefer-hardware"
    };
    if (videoDesc && videoDesc.byteLength > 0) decConfig.description = videoDesc;

    let decSupport = { supported: false };
    try { decSupport = await VideoDecoder.isConfigSupported(decConfig); } catch {}
    if (!decSupport.supported) {
      delete decConfig.hardwareAcceleration;
      try { decSupport = await VideoDecoder.isConfigSupported(decConfig); } catch {}
    }
    if (!decSupport.supported) {
      throw new Error(`Codec video sumber (${videoTrack.codec}) belum didukung WebCodecs di perangkat ini.`);
    }

    const encConfig = await pickBestHardwareAvcEncoderConfig(outW, outH, targetFps, targetBitrate);

    // Siapkan Audio Passthrough (hanya jika codec AAC mp4a.40.*)
    const audioCodecStr = String(audioTrack?.codec || "").toLowerCase();
    const canCopyAudio = Boolean(
      audioTrack &&
      audioSamples.length > 0 &&
      (audioCodecStr.startsWith("mp4a") || audioCodecStr === "opus")
    );
    const muxAudioCfg = canCopyAudio
      ? {
          codec: audioCodecStr.startsWith("mp4a") ? "aac" : "opus",
          numberOfChannels: Number(audioTrack.audio?.channel_count || 2),
          sampleRate: Number(audioTrack.audio?.sample_rate || 48000)
        }
      : undefined;

    const muxTarget = new global.Mp4Muxer.ArrayBufferTarget();
    const muxer = new global.Mp4Muxer.Muxer({
      target: muxTarget,
      video: { codec: "avc", width: outW, height: outH },
      ...(muxAudioCfg ? { audio: muxAudioCfg } : {}),
      fastStart: "in-memory",
      firstTimestampBehavior: "offset"
    });

    let fatalError = null;
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d", { alpha: false });

    let encodedCount = 0;
    try {
      encoder = new VideoEncoder({
        output: (chunk, meta) => {
          try { muxer.addVideoChunk(chunk, meta); } catch (e) { fatalError = e; }
        },
        error: (e) => { fatalError = e; }
      });
      encoder.configure(encConfig);

      // Resampling frame: bila user memilih FPS lebih rendah (mis. 60->30), lompati frame di antara slot target
      const targetFrameDurUs = Math.round(1_000_000 / targetFps);
      const shouldDownsample = !keepSourceFps && targetFps < srcFpsEst - 1;
      let nextEmitUs = -1;
      let decodedCount = 0;
      const totalInputSamples = videoSamples.length;
      const keyFrameInterval = Math.max(15, Math.round(targetFps * 2));

      const drawVideoFrameOriented = (vf) => {
        ctx.save();
        ctx.fillStyle = "#000000";
        ctx.fillRect(0, 0, outW, outH);
        if (rotDeg === 90) {
          ctx.translate(outW, 0);
          ctx.rotate(Math.PI / 2);
          ctx.drawImage(vf, 0, 0, outH, outW);
        } else if (rotDeg === 180) {
          ctx.translate(outW, outH);
          ctx.rotate(Math.PI);
          ctx.drawImage(vf, 0, 0, outW, outH);
        } else if (rotDeg === 270) {
          ctx.translate(0, outH);
          ctx.rotate(-Math.PI / 2);
          ctx.drawImage(vf, 0, 0, outH, outW);
        } else {
          ctx.drawImage(vf, 0, 0, outW, outH);
        }
        ctx.restore();
      };

      decoder = new VideoDecoder({
        output: (vFrame) => {
          try {
            if (cancelled || fatalError) return;
            decodedCount += 1;
            const tsUs = Number(vFrame.timestamp || 0);
            if (shouldDownsample) {
              if (nextEmitUs < 0) nextEmitUs = tsUs;
              if (tsUs + targetFrameDurUs * 0.25 < nextEmitUs) return;
              while (nextEmitUs <= tsUs + targetFrameDurUs * 0.25) {
                nextEmitUs += targetFrameDurUs;
              }
            }

            drawVideoFrameOriented(vFrame);
            const videoSec = tsUs / 1_000_000;
            drawCompositeOverlayAtVideoTime(ctx, outW, outH, videoSec, srcDurSec, v2Json, clip, formObj, trackInfo, opts);

            const outDurUs = shouldDownsample
              ? targetFrameDurUs
              : Math.max(1000, Number(vFrame.duration || targetFrameDurUs));
            const outVf = new VideoFrame(canvas, { timestamp: tsUs, duration: outDurUs });
            try {
              if (encoder && encoder.state === "configured") {
                encoder.encode(outVf, { keyFrame: encodedCount % keyFrameInterval === 0 });
                encodedCount += 1;
              }
            } finally {
              outVf.close();
            }
          } catch (err) {
            fatalError = err;
          } finally {
            vFrame.close();
          }
        },
        error: (e) => { fatalError = e; }
      });
      decoder.configure(decConfig);

      report(14, "Merender video...");

      // Stream samples dengan ketat backpressure agar RAM HP 6 GB selalu flat & tidak crash!
      const waitDrain = async () => {
        while (
          !cancelled &&
          !fatalError &&
          ((decoder && decoder.decodeQueueSize > 8) || (encoder && encoder.encodeQueueSize > 6))
        ) {
          await new Promise((r) => setTimeout(r, 8));
        }
      };

      for (let i = 0; i < totalInputSamples; i += 1) {
        if (cancelled) throw new Error("Render dibatalkan.");
        if (fatalError) throw fatalError;

        const s = videoSamples[i];
        decoder.decode(new EncodedVideoChunk({
          type: s.isSync ? "key" : "delta",
          timestamp: s.timestampUs,
          duration: s.durationUs,
          data: s.data
        }));
        videoSamples[i] = null; // Lepas memori segera setelah dimasukkan ke decoder

        if (i % 4 === 0) {
          await waitDrain();
        }
        if (i % 12 === 0 || i === totalInputSamples - 1) {
          const pct = 14 + ((i + 1) / totalInputSamples) * 76;
          report(pct, `Merender video (${i + 1}/${totalInputSamples} frame)...`);
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      await decoder.flush();
      if (fatalError) throw fatalError;
      if (cancelled) throw new Error("Render dibatalkan.");

      report(92, "Menyelesaikan render video...");
      await encoder.flush();
      if (fatalError) throw fatalError;
    } finally {
      try { if (decoder && decoder.state !== "closed") decoder.close(); } catch {}
      try { if (encoder && encoder.state !== "closed") encoder.close(); } catch {}
      decoder = null;
      encoder = null;
      canvas.width = 0;
      canvas.height = 0;
    }

    // Mux audio asli langsung (0 ms re-encode!)
    if (canCopyAudio) {
      for (let ai = 0; ai < audioSamples.length; ai += 1) {
        const a = audioSamples[ai];
        try {
          muxer.addAudioChunkRaw(a.data, "key", a.timestampUs, a.durationUs);
        } catch {}
        audioSamples[ai] = null;
      }
    }

    report(97, "Menyusun file video...");
    muxer.finalize();
    const blob = new Blob([muxTarget.buffer], { type: "video/mp4" });
    report(100, "Selesai! Video siap disimpan.");
    return {
      blob,
      ext: "mp4",
      engine: "webcodecs",
      outWidth: outW,
      outHeight: outH,
      framesEncoded: encodedCount
    };
  }

  // Dispatcher utama: Auto (WebCodecs GPU -> fallback FFmpeg.wasm), atau paksa WebCodecs / FFmpeg
  async function renderSkeletonVideoAuto(videoEl, localFile, v2Json, clip, formObj, trackInfo, opts = {}, onProgress = null) {
    const mode = String(opts.engineMode || "auto").toLowerCase();
    const wantWebCodecs = mode === "webcodecs" || (mode === "auto" && isWebCodecsSupported());

    if (wantWebCodecs) {
      try {
        return await renderSkeletonVideoWithWebCodecs(videoEl, localFile, v2Json, clip, formObj, trackInfo, opts, onProgress);
      } catch (wcErr) {
        if (mode === "webcodecs" || /dibatalkan/i.test(String(wcErr?.message || ""))) {
          throw wcErr;
        }
        if (typeof onProgress === "function") {
          onProgress(10, `Fallback ke FFmpeg.wasm (${wcErr?.message || "format khusus"})...`);
        }
      }
    }

    const res = await renderSkeletonVideoWithFfmpeg(videoEl, localFile, v2Json, clip, formObj, trackInfo, opts, onProgress);
    return { ...res, engine: "ffmpeg" };
  }


  // ==================== 8. BANDWIDTH VIDEO LOADER (DIRECT DRIVE CORS -> CHUNKED RANGE STREAM) ====================
  async function fetchVideoViaBandwidth(opts = {}, onProgress = null) {
    const fileId = String(opts.fileId || "").trim();
    const apiKey = String(opts.drivePublicApiKey || "").trim();
    const expectedBytes = Number(opts.expectedBytes || 0);
    const fileName = String(opts.fileName || "video.mp4");

    if (!fileId) throw new Error("ID file video tidak ditemukan.");

    const controller = new AbortController();
    let cancelled = false;
    const cancelHandle = {
      cancel: () => {
        cancelled = true;
        try { controller.abort(); } catch {}
      }
    };
    if (typeof opts.onRegisterCancel === "function") {
      opts.onRegisterCancel(cancelHandle);
    }

    const report = (pct, txt) => {
      if (typeof onProgress === "function") {
        onProgress(clamp(Math.round(pct), 1, 100), txt);
      }
    };

    // 1. Coba Direct Drive API v3 (0 MB bandwidth Vercel) bila API key publik tersedia
    if (apiKey) {
      const directUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&key=${encodeURIComponent(apiKey)}`;
      report(3, "Menghubungkan ke Drive...");
      try {
        const resp = await fetch(directUrl, { mode: "cors", signal: controller.signal });
        if (resp.ok && resp.body && typeof resp.body.getReader === "function") {
          const totalBytes = Number(resp.headers.get("content-length") || expectedBytes || 0);
          const reader = resp.body.getReader();
          const chunks = [];
          let received = 0;
          let lastEmit = 0;
          while (true) {
            if (cancelled) throw new Error("Dibatalkan.");
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(value);
              received += value.byteLength;
              const now = Date.now();
              if (now - lastEmit >= 120) {
                lastEmit = now;
                const recMb = (received / 1048576).toFixed(1);
                if (totalBytes > 0) {
                  const totMb = (totalBytes / 1048576).toFixed(1);
                  report(clamp(Math.round((received / totalBytes) * 96) + 2, 3, 98), `Memuat ${recMb} / ${totMb} MB`);
                } else {
                  report(45, `Memuat ${recMb} MB`);
                }
              }
            }
          }
          if (cancelled) throw new Error("Dibatalkan.");
          const blob = new Blob(chunks, { type: "video/mp4" });
          const file = new File([blob], fileName, { type: "video/mp4" });
          report(100, "Siap diproses");
          return { file, via: "drive_direct" };
        }
      } catch (e) {
        if (cancelled || e?.name === "AbortError") throw new Error("Dibatalkan.");
      }
    }

    // 2. Chunked Range Fetch lewat /api/app?route=video-stream (3 MB/chunk, paralel 2 worker + auto-retry)
    const streamUrl = `/api/app?route=video-stream&id=${encodeURIComponent(fileId)}`;
    const CHUNK = 3 * 1024 * 1024;
    report(3, "Mengambil video...");

    const fetchChunkWithRetry = async (start, end, retries = 2) => {
      let lastErr = null;
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        if (cancelled) throw new Error("Dibatalkan.");
        try {
          const r = await fetch(streamUrl, {
            headers: { Range: `bytes=${start}-${end}` },
            signal: controller.signal
          });
          if (!r.ok && r.status !== 206) {
            throw new Error(`HTTP ${r.status}`);
          }
          const cr = r.headers.get("Content-Range") || "";
          const mTot = cr.match(/\/(\d+)$/);
          const total = mTot ? Number(mTot[1]) : 0;
          const buf = new Uint8Array(await r.arrayBuffer());
          return { buf, total };
        } catch (err) {
          if (cancelled || err?.name === "AbortError") throw new Error("Dibatalkan.");
          lastErr = err;
          if (attempt < retries) {
            await new Promise((res) => setTimeout(res, 400 * (attempt + 1)));
          }
        }
      }
      throw lastErr || new Error("Gagal mengambil potongan video.");
    };

    const firstEnd = expectedBytes > 0 ? Math.min(CHUNK - 1, expectedBytes - 1) : CHUNK - 1;
    const first = await fetchChunkWithRetry(0, firstEnd);
    const totalSize = first.total || expectedBytes || first.buf.byteLength;

    if (first.buf.byteLength >= totalSize || first.buf.byteLength < CHUNK) {
      const blob = new Blob([first.buf], { type: "video/mp4" });
      const file = new File([blob], fileName, { type: "video/mp4" });
      report(100, "Siap diproses");
      return { file, via: "bandwidth" };
    }

    const totalChunks = Math.ceil(totalSize / CHUNK);
    const parts = new Array(totalChunks);
    parts[0] = first.buf;
    let receivedBytes = first.buf.byteLength;

    const emitChunkProg = () => {
      const recMb = (receivedBytes / 1048576).toFixed(1);
      const totMb = (totalSize / 1048576).toFixed(1);
      const pct = clamp(Math.round((receivedBytes / Math.max(1, totalSize)) * 96) + 2, 4, 98);
      report(pct, `Memuat ${recMb} / ${totMb} MB`);
    };
    emitChunkProg();

    let nextIdx = 1;
    const workerCount = Math.min(2, totalChunks - 1);
    const runWorker = async () => {
      while (true) {
        if (cancelled) return;
        const idx = nextIdx++;
        if (idx >= totalChunks) return;
        const start = idx * CHUNK;
        const end = Math.min(start + CHUNK - 1, totalSize - 1);
        const { buf } = await fetchChunkWithRetry(start, end);
        if (cancelled) return;
        parts[idx] = buf;
        receivedBytes += buf.byteLength;
        emitChunkProg();
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    if (cancelled) throw new Error("Dibatalkan.");

    const blob = new Blob(parts, { type: "video/mp4" });
    const file = new File([blob], fileName, { type: "video/mp4" });
    report(100, "Siap diproses");
    return { file, via: "bandwidth" };
  }

  global.WansFormAnalyzerV2 = {
    COCO_BONES,
    getTracksStats,
    buildCoordMapper,
    mapVideoTimeToSourceSec,
    computeTimelineWindows,
    sampleInterpolatedTrack,
    drawTechSkeletonOverlay,
    drawCompactVideoHud,
    drawEndCardFrame,
    drawRecapMetaIndicators,
    drawCompositeOverlayAtVideoTime,
    ensureFfmpegWasmReady,
    subscribeFfmpegStatus,
    getFfmpegStatus,
    isWebCodecsSupported,
    ensureWebCodecsLibsReady,
    ensureActiveEngineReady,
    renderSkeletonVideoWithWebCodecs,
    renderSkeletonVideoWithFfmpeg,
    renderSkeletonVideoAuto,
    fetchVideoViaBandwidth
  };
})(window);
