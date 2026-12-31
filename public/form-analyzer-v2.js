// Wans Form Analyzer v2 Engine — Precision Tech Skeleton (Normal & Slowmo), GPX Sync, PNG & Video Mix Export
(function (global) {
  "use strict";

  const COCO_BONES = [
    [5, 6],   // shoulders
    [11, 12], // hips
    [5, 11],  // left torso
    [6, 12],  // right torso
    [5, 7],   // left upper arm
    [7, 9],   // left forearm
    [6, 8],   // right upper arm
    [8, 10],  // right forearm
    [11, 13], // left thigh
    [13, 15], // left shin
    [12, 14], // right thigh
    [14, 16]  // right shin
  ];

  const COCO_FACE_BONES = [
    [0, 1], [0, 2], [1, 3], [2, 4]
  ];

  const JOINT_INDICES = [0, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
  const FONT_SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function calcAngleDeg(a, b, c) {
    if (!a || !b || !c) return null;
    const v1x = a[0] - b[0];
    const v1y = a[1] - b[1];
    const v2x = c[0] - b[0];
    const v2y = c[1] - b[1];
    const m1 = Math.hypot(v1x, v1y);
    const m2 = Math.hypot(v2x, v2y);
    if (m1 < 1e-4 || m2 < 1e-4) return null;
    const cos = clamp((v1x * v2x + v1y * v2y) / (m1 * m2), -1, 1);
    return Math.round((Math.acos(cos) * 180) / Math.PI);
  }

  function calcLeanDeg(shMid, hipMid) {
    if (!shMid || !hipMid) return null;
    const dx = shMid[0] - hipMid[0];
    const dy = hipMid[1] - shMid[1];
    if (Math.hypot(dx, dy) < 1e-4) return null;
    return Math.round((Math.abs(Math.atan2(dx, Math.max(1e-4, dy))) * 180) / Math.PI * 10) / 10;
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

  function hexToRgba(hex, alpha = 1) {
    const s = String(hex || "#22d3ee").replace("#", "").trim();
    if (s.length === 3) {
      const r = parseInt(s[0] + s[0], 16);
      const g = parseInt(s[1] + s[1], 16);
      const b = parseInt(s[2] + s[2], 16);
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
    if (s.length >= 6) {
      const r = parseInt(s.slice(0, 2), 16);
      const g = parseInt(s.slice(2, 4), 16);
      const b = parseInt(s.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      }
    }
    return `rgba(34, 211, 238, ${alpha})`;
  }

  // Konversi koordinat normalisasi [0..1] dari ruang `out_wh` ke koordinat piksel video target (drawW x drawH)
  function buildCoordMapper(v2Json, drawW, drawH) {
    const outWh = Array.isArray(v2Json?.out_wh) && v2Json.out_wh.length >= 2
      ? [Number(v2Json.out_wh[0]), Number(v2Json.out_wh[1])]
      : null;
    const framing = String(v2Json?.framing || "crop").toLowerCase();

    if (!outWh || !outWh[0] || !outWh[1] || !drawW || !drawH) {
      return (nx, ny) => [nx * drawW, ny * drawH];
    }

    const outAspect = outWh[0] / outWh[1];
    const vidAspect = drawW / drawH;

    // Jika rasio video sama dengan out_wh (mis. preview 810x1440 atau Hi-Res 1080x1920 9:16), map langsung
    if (Math.abs(outAspect - vidAspect) <= 0.04) {
      return (nx, ny) => [nx * drawW, ny * drawH];
    }

    // Jika video Hi-Res lebih lebar/tinggi dari out_wh (framing === "crop"), hitung center-crop sub-rect
    if (framing === "crop") {
      if (vidAspect > outAspect) {
        const cropW = drawH * outAspect;
        const offX = (drawW - cropW) / 2;
        return (nx, ny) => [offX + nx * cropW, ny * drawH];
      }
      const cropH = drawW / outAspect;
      const offY = (drawH - cropH) / 2;
      return (nx, ny) => [nx * drawW, offY + ny * cropH];
    }

    return (nx, ny) => [nx * drawW, ny * drawH];
  }

  // Pemetaan waktu presisi: Normal 1x maupun Slowmo konstan dari Premiere Pro -> sourceTimeSec
  function mapVideoTimeToSourceSec(videoTimeSec, videoDurSec, v2Json, syncMode = "auto", offsetSec = 0) {
    const jsonDur = Number(v2Json?.duration_sec || 0);
    const vDur = Number(videoDurSec || 0);
    const t = Math.max(0, Number(videoTimeSec || 0));

    let scale = 1.0;
    let detectedSlowmo = false;
    let effectiveRatio = 1.0;

    if (syncMode === "normal") {
      scale = 1.0;
    } else if (syncMode === "slowmo_05") {
      scale = 0.5;
      detectedSlowmo = true;
    } else if (syncMode === "slowmo_04") {
      scale = 0.4;
      detectedSlowmo = true;
    } else if (syncMode === "slowmo_025") {
      scale = 0.25;
      detectedSlowmo = true;
    } else {
      // Auto: jika durasi video > durasi JSON * 1.15 (Premiere Pro constant slowmo), petakan linear full durasi!
      if (jsonDur > 0.5 && vDur > jsonDur * 1.15) {
        scale = jsonDur / vDur;
        detectedSlowmo = true;
      } else if (jsonDur > 0.5 && vDur > 0.5 && Math.abs(vDur - jsonDur) > 0.25 && vDur < jsonDur * 0.9) {
        scale = jsonDur / vDur;
      } else {
        scale = 1.0;
      }
    }

    effectiveRatio = scale;
    const rawSrc = t * scale + (Number(offsetSec) || 0);
    const clampedSrc = jsonDur > 0 ? clamp(rawSrc, 0, jsonDur) : Math.max(0, rawSrc);
    return {
      srcTimeSec: clampedSrc,
      scale: effectiveRatio,
      isSlowmo: detectedSlowmo
    };
  }

  // Deteksi otomatis struktur `tracks`:
  // - Format v2 Wans Preview Studio (track-major): tracks[runnerIdx][frameIdx] = [bbox, keypoints] | null
  // - Format cadangan (frame-major): tracks[frameIdx][runnerIdx] = [bbox, keypoints] | null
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

    // Jika outerLen <= innerMax (mis. 1..8 pelari x 150..600 frame), atau cocok panjang metrics/statuses -> track-major!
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
    return {
      mode: layout.mode,
      trackCount: layout.trackCount,
      frameCount: layout.frameCount
    };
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

    return { bbox, kps, frameIndex: Math.round(exactFrame) };
  }

  // Ambil & interpolasi sub-frame COCO 17 keypoints untuk track tertentu
  function sampleInterpolatedTrack(v2Json, srcTimeSec, trackIdx = 0) {
    const layout = inspectTracksLayout(v2Json);
    const numFrames = layout.frameCount;
    if (numFrames === 0 || layout.trackCount === 0) return null;

    const jsonDur = Number(v2Json?.duration_sec || 0);
    const fps = Number(v2Json?.out_fps || v2Json?.fps || 30);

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

  // Render Tech Skeleton Overlay presisi ke Canvas 2D (mendukung multi-pelari & gerak real-time 60fps)
  function drawTechSkeletonOverlay(ctx, width, height, v2Json, srcTimeSec, opts = {}) {
    if (!ctx || !v2Json) return null;
    const layout = inspectTracksLayout(v2Json);
    if (layout.frameCount === 0 || layout.trackCount === 0) return null;

    // Cek skel_window bila respectWindow aktif
    let windowAlpha = 1;
    const skelWin = Array.isArray(v2Json.skel_window) && v2Json.skel_window.length >= 2
      ? [Number(v2Json.skel_window[0]), Number(v2Json.skel_window[1])]
      : null;

    let wipeInY = null;
    let wipeOutY = null;
    if (opts.respectWindow !== false && skelWin && Number.isFinite(skelWin[0]) && Number.isFinite(skelWin[1])) {
      const wipeDur = 0.65;
      if (srcTimeSec < skelWin[0] - wipeDur || srcTimeSec > skelWin[1] + wipeDur) {
        return null;
      }
      if (srcTimeSec < skelWin[0]) {
        const p = clamp((srcTimeSec - (skelWin[0] - wipeDur)) / wipeDur, 0, 1);
        wipeInY = p * height;
        windowAlpha = clamp(p * 1.35, 0, 1);
      } else if (srcTimeSec > skelWin[1]) {
        const p = clamp((srcTimeSec - skelWin[1]) / wipeDur, 0, 1);
        wipeOutY = p * height;
        windowAlpha = clamp(1 - p * 1.15, 0, 1);
      }
    }

    const activeSamples = [];
    if (opts.trackIndex != null && opts.trackIndex >= 0 && opts.trackIndex < layout.trackCount) {
      const s = sampleInterpolatedTrack(v2Json, srcTimeSec, opts.trackIndex);
      if (s && Array.isArray(s.kps) && s.kps.length >= 13) activeSamples.push(s);
    } else {
      for (let tIdx = 0; tIdx < layout.trackCount; tIdx += 1) {
        const s = sampleInterpolatedTrack(v2Json, srcTimeSec, tIdx);
        if (s && Array.isArray(s.kps) && s.kps.length >= 13) activeSamples.push(s);
      }
    }
    if (activeSamples.length === 0) return null;

    const baseStyle = v2Json.style && typeof v2Json.style === "object" ? v2Json.style : {};
    const laserColor = opts.laserColor || baseStyle.laser_color || "#22d3ee";
    const opacity = clamp(Number(opts.opacity ?? baseStyle.opacity ?? 0.72), 0.1, 1) * windowAlpha;
    const thicknessFactor = clamp(Number(opts.thickness ?? baseStyle.thickness ?? 0.65), 0.2, 1.8);
    const glow = opts.glow !== undefined ? Boolean(opts.glow) : baseStyle.glow !== false;
    const glowIntensity = clamp(Number(opts.glowIntensity ?? baseStyle.glow_intensity ?? 0.85), 0, 1.5);
    const showAngles = opts.showAngles !== undefined ? Boolean(opts.showAngles) : baseStyle.show_angles !== false;
    const showStatus = opts.showStatus !== undefined ? Boolean(opts.showStatus) : baseStyle.show_status !== false;
    const scanAnim = opts.scanAnim !== undefined ? Boolean(opts.scanAnim) : baseStyle.scan_anim !== false;
    const faceDetail = Boolean(v2Json.face_detail);

    const mapPt = buildCoordMapper(v2Json, width, height);
    const minDim = Math.min(width, height);
    const lineW = Math.max(1.8, (minDim / 210) * thicknessFactor);
    const jointR = Math.max(2.6, lineW * 1.18);
    const confThresh = 0.28;

    const drawSingleSample = (sample) => {
      const tIdx = sample.trackIndex || 0;
      const pts = sample.kps.map((kp) => {
        if (!Array.isArray(kp) || kp.length < 3 || Number(kp[2]) < confThresh) return null;
        const [px, py] = mapPt(Number(kp[0]), Number(kp[1]));
        return [px, py, Number(kp[2])];
      });

      ctx.save();
      ctx.globalAlpha = opacity;
      if (wipeInY !== null || wipeOutY !== null) {
        ctx.beginPath();
        if (wipeInY !== null && wipeOutY === null) {
          ctx.rect(0, 0, width, wipeInY);
        } else if (wipeOutY !== null && wipeInY === null) {
          ctx.rect(0, wipeOutY, width, Math.max(0, height - wipeOutY));
        }
        ctx.clip();
      }

      // 1. Subtle Tech Bounding Box & Scanline Animation (saat scan_anim aktif)
      if (Array.isArray(sample.bbox) && sample.bbox.length >= 4 && (scanAnim || showStatus)) {
        const [bx1, by1] = mapPt(Number(sample.bbox[0]), Number(sample.bbox[1]));
        const [bx2, by2] = mapPt(Number(sample.bbox[0]) + Number(sample.bbox[2]), Number(sample.bbox[1]) + Number(sample.bbox[3]));
        const bw = Math.max(12, bx2 - bx1);
        const bh = Math.max(20, by2 - by1);
        const cornerLen = clamp(Math.min(bw, bh) * 0.14, 10, 26);

        ctx.save();
        ctx.strokeStyle = hexToRgba(laserColor, 0.7);
        ctx.lineWidth = Math.max(1.5, lineW * 0.65);
        if (glow) {
          ctx.shadowColor = laserColor;
          ctx.shadowBlur = 10 * glowIntensity;
        }
        const corners = [
          [[bx1, by1 + cornerLen], [bx1, by1], [bx1 + cornerLen, by1]],
          [[bx2 - cornerLen, by1], [bx2, by1], [bx2, by1 + cornerLen]],
          [[bx1, by2 - cornerLen], [bx1, by2], [bx1 + cornerLen, by2]],
          [[bx2 - cornerLen, by2], [bx2, by2], [bx2, by2 - cornerLen]]
        ];
        corners.forEach((c) => {
          ctx.beginPath();
          ctx.moveTo(c[0][0], c[0][1]);
          ctx.lineTo(c[1][0], c[1][1]);
          ctx.lineTo(c[2][0], c[2][1]);
          ctx.stroke();
        });

        if (scanAnim) {
          const phase = (srcTimeSec * 0.65) % 1;
          const scanY = by1 + bh * (phase < 0.5 ? phase * 2 : (1 - phase) * 2);
          const grad = ctx.createLinearGradient(bx1, scanY, bx2, scanY);
          grad.addColorStop(0, "transparent");
          grad.addColorStop(0.25, hexToRgba(laserColor, 0.55));
          grad.addColorStop(0.5, hexToRgba("#ffffff", 0.85));
          grad.addColorStop(0.75, hexToRgba(laserColor, 0.55));
          grad.addColorStop(1, "transparent");
          ctx.strokeStyle = grad;
          ctx.lineWidth = Math.max(1.5, lineW * 0.6);
          ctx.beginPath();
          ctx.moveTo(bx1 + 4, scanY);
          ctx.lineTo(bx2 - 4, scanY);
          ctx.stroke();
        }

        if (showStatus) {
          const trkMetric = Array.isArray(v2Json.metrics) ? v2Json.metrics[tIdx] : null;
          const statusTxt =
            (Array.isArray(v2Json.statuses) && v2Json.statuses[tIdx]) ||
            trkMetric?.grade ||
            v2Json.hero_metrics?.grade ||
            "";
          const scVal = trkMetric?.score ?? v2Json.hero_metrics?.score;
          const pillText = statusTxt
            ? `${String(statusTxt).toUpperCase()}${scVal != null ? ` · ${scVal}` : ""}`
            : (scVal != null ? `FORM ${scVal}` : "");
        if (pillText) {
          const fs = clamp(Math.round(minDim * 0.022), 11, 18);
          ctx.font = `800 ${fs}px ${FONT_SANS}`;
          const tw = ctx.measureText(pillText).width;
          const pw = tw + fs * 1.3;
          const ph = fs * 1.7;
          const px = clamp(bx1, 8, Math.max(8, width - pw - 8));
          const py = Math.max(8, by1 - ph - 6);
          ctx.shadowBlur = 0;
          ctx.globalAlpha = clamp(opacity + 0.22, 0.2, 0.96);
          roundRectPath(ctx, px, py, pw, ph, ph / 2);
          ctx.fillStyle = "rgba(9, 15, 28, 0.78)";
          ctx.fill();
          ctx.strokeStyle = laserColor;
          ctx.lineWidth = 1.5;
          ctx.stroke();
          ctx.fillStyle = "#f8fafc";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(pillText, px + pw / 2, py + ph / 2 + 0.5);
        }
      }
      ctx.restore();
    }

    // 2. Tulang Skeleton (Glow layer + Core bright laser layer)
    const bonesToDraw = faceDetail ? [...COCO_BONES, ...COCO_FACE_BONES] : COCO_BONES;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (glow) {
      ctx.save();
      ctx.strokeStyle = hexToRgba(laserColor, 0.55);
      ctx.lineWidth = lineW * 2.1;
      ctx.shadowColor = laserColor;
      ctx.shadowBlur = 14 * glowIntensity;
      for (const [i, j] of bonesToDraw) {
        if (pts[i] && pts[j]) {
          ctx.beginPath();
          ctx.moveTo(pts[i][0], pts[i][1]);
          ctx.lineTo(pts[j][0], pts[j][1]);
          ctx.stroke();
        }
      }
      // Garis leher (hidung ke titik tengah bahu)
      if (pts[0] && pts[5] && pts[6]) {
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        ctx.lineTo((pts[5][0] + pts[6][0]) / 2, (pts[5][1] + pts[6][1]) / 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    ctx.save();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = lineW * 0.85;
    if (glow) {
      ctx.shadowColor = laserColor;
      ctx.shadowBlur = 6 * glowIntensity;
    }
    for (const [i, j] of bonesToDraw) {
      if (pts[i] && pts[j]) {
        ctx.beginPath();
        ctx.moveTo(pts[i][0], pts[i][1]);
        ctx.lineTo(pts[j][0], pts[j][1]);
        ctx.stroke();
      }
    }
    if (pts[0] && pts[5] && pts[6]) {
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      ctx.lineTo((pts[5][0] + pts[6][0]) / 2, (pts[5][1] + pts[6][1]) / 2);
      ctx.stroke();
    }
    ctx.restore();

    // 3. Sendi (Joint Rings)
    ctx.save();
    if (glow) {
      ctx.shadowColor = laserColor;
      ctx.shadowBlur = 8 * glowIntensity;
    }
    for (const jIdx of JOINT_INDICES) {
      const p = pts[jIdx];
      if (!p) continue;
      ctx.beginPath();
      ctx.arc(p[0], p[1], jointR, 0, Math.PI * 2);
      ctx.fillStyle = "#0b1220";
      ctx.fill();
      ctx.lineWidth = Math.max(1.5, lineW * 0.55);
      ctx.strokeStyle = laserColor;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(p[0], p[1], Math.max(1.2, jointR * 0.42), 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();
    }
    ctx.restore();

    // 4. Label Sudut Sendi Live (Knee, Elbow, Lean)
    if (showAngles) {
      const drawAngleBadge = (pt, label) => {
        if (!pt || !label) return;
        const fs = clamp(Math.round(minDim * 0.019), 10, 15);
        ctx.save();
        ctx.globalAlpha = clamp(opacity + 0.28, 0.35, 0.96);
        ctx.font = `800 ${fs}px ${FONT_SANS}`;
        const tw = ctx.measureText(label).width;
        const pw = tw + 10;
        const ph = fs + 6;
        const px = clamp(pt[0] + jointR + 6, 6, width - pw - 6);
        const py = clamp(pt[1] - ph / 2, 6, height - ph - 6);
        roundRectPath(ctx, px, py, pw, ph, 6);
        ctx.fillStyle = "rgba(9, 15, 28, 0.78)";
        ctx.fill();
        ctx.strokeStyle = hexToRgba(laserColor, 0.75);
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.fillStyle = "#f8fafc";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(label, px + pw / 2, py + ph / 2 + 0.5);
        ctx.restore();
      };

      const lKnee = calcAngleDeg(pts[11], pts[13], pts[15]);
      const rKnee = calcAngleDeg(pts[12], pts[14], pts[16]);
      if (lKnee != null && (!rKnee || (pts[13][2] >= pts[14][2]))) drawAngleBadge(pts[13], `${lKnee}°`);
      else if (rKnee != null) drawAngleBadge(pts[14], `${rKnee}°`);

      const lElbow = calcAngleDeg(pts[5], pts[7], pts[9]);
      const rElbow = calcAngleDeg(pts[6], pts[8], pts[10]);
      if (lElbow != null && (!rElbow || (pts[7][2] >= pts[8][2]))) drawAngleBadge(pts[7], `${lElbow}°`);
      else if (rElbow != null) drawAngleBadge(pts[8], `${rElbow}°`);

      if (pts[5] && pts[6] && pts[11] && pts[12]) {
        const shMid = [(pts[5][0] + pts[6][0]) / 2, (pts[5][1] + pts[6][1]) / 2];
        const hipMid = [(pts[11][0] + pts[12][0]) / 2, (pts[11][1] + pts[12][1]) / 2];
        const lean = calcLeanDeg(shMid, hipMid);
        if (lean != null) {
          drawAngleBadge([shMid[0], (shMid[1] + hipMid[1]) / 2], `L ${lean}°`);
        }
      }
    }

      ctx.restore();
    };

    for (const s of activeSamples) {
      drawSingleSample(s);
    }

    const drawScannerWipeBar = (barY, labelTxt) => {
      if (barY == null) return;
      ctx.save();
      const grad = ctx.createLinearGradient(0, barY - 22, 0, barY + 22);
      grad.addColorStop(0, "transparent");
      grad.addColorStop(0.5, hexToRgba(laserColor, 0.92));
      grad.addColorStop(1, "transparent");
      ctx.fillStyle = grad;
      ctx.fillRect(0, barY - 22, width, 44);

      ctx.shadowColor = laserColor;
      ctx.shadowBlur = 16 * glowIntensity;
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = Math.max(2.5, lineW * 1.1);
      ctx.beginPath();
      ctx.moveTo(0, barY);
      ctx.lineTo(width, barY);
      ctx.stroke();

      if (labelTxt) {
        const fs = clamp(Math.round(minDim * 0.022), 11, 17);
        ctx.font = `800 ${fs}px ${FONT_SANS}`;
        const px = Math.max(12, width - ctx.measureText(labelTxt).width - 28);
        const py = clamp(barY - fs - 10, 10, height - fs - 16);
        ctx.shadowBlur = 0;
        ctx.fillStyle = "rgba(9, 15, 28, 0.82)";
        roundRectPath(ctx, px - 8, py - 4, ctx.measureText(labelTxt).width + 16, fs + 8, 8);
        ctx.fill();
        ctx.fillStyle = laserColor;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(labelTxt, px, py);
      }
      ctx.restore();
    };
    if (wipeInY !== null) drawScannerWipeBar(wipeInY, "SCAN IN");
    if (wipeOutY !== null) drawScannerWipeBar(wipeOutY, "SCAN OUT");

    return activeSamples[0];
  }

  // Gambar HUD mini transparan di sudut video saat Preview / Export Video Mix
  function drawCompactVideoHud(ctx, width, height, clip, formObj, trackInfo, laserColor = "#22d3ee") {
    if (!ctx || !formObj) return;
    const minDim = Math.min(width, height);
    const pad = Math.round(minDim * 0.036);
    const boxW = Math.min(width - pad * 2, Math.round(minDim * 0.56));
    const fsTitle = clamp(Math.round(minDim * 0.024), 12, 22);
    const fsSub = clamp(Math.round(minDim * 0.018), 10, 16);
    const fsVal = clamp(Math.round(minDim * 0.028), 14, 26);

    const pills = [];
    if (formObj.cadence_est != null) pills.push({ k: "CAD", v: `${formObj.cadence_est}` });
    if (formObj.sym != null) pills.push({ k: "SYM", v: `${formObj.sym}%` });
    if (formObj.lean != null) pills.push({ k: "LEAN", v: `${formObj.lean}°` });
    if (trackInfo?.spotPaceText || trackInfo?.avgPaceText) {
      pills.push({ k: "PACE", v: (trackInfo.spotPaceText || trackInfo.avgPaceText).replace(" /km", "") });
    } else if (formObj.knee != null) {
      pills.push({ k: "KNEE", v: `${formObj.knee}°` });
    }

    const boxH = Math.round(fsTitle * 2.1 + fsVal * 2.1 + pad * 0.9);
    const x = pad;
    const y = height - boxH - pad;

    ctx.save();
    roundRectPath(ctx, x, y, boxW, boxH, 16);
    ctx.fillStyle = "rgba(9, 15, 28, 0.72)";
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = hexToRgba(laserColor, 0.55);
    ctx.stroke();

    // Header row
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    ctx.font = `800 ${fsTitle}px ${FONT_SANS}`;
    ctx.fillStyle = "#ffffff";
    ctx.fillText("Wans Form Analyzer", x + 14, y + 12);

    if (formObj.score != null) {
      ctx.textAlign = "right";
      ctx.fillStyle = laserColor;
      ctx.fillText(`${formObj.score}/100`, x + boxW - 14, y + 12);
    }

    // Metrics row
    const cols = Math.min(4, pills.length);
    if (cols > 0) {
      const colW = (boxW - 28) / cols;
      const rowY = y + Math.round(fsTitle * 1.9) + 10;
      pills.slice(0, cols).forEach((p, idx) => {
        const px = x + 14 + idx * colW;
        ctx.textAlign = "left";
        ctx.font = `700 ${Math.max(9, fsSub - 2)}px ${FONT_SANS}`;
        ctx.fillStyle = "#94a3b8";
        ctx.fillText(p.k, px, rowY);
        ctx.font = `900 ${fsVal}px ${FONT_SANS}`;
        ctx.fillStyle = "#f8fafc";
        ctx.fillText(p.v, px, rowY + fsSub + 2);
      });
    }

    // Credit kanan bawah video
    ctx.textAlign = "right";
    ctx.textBaseline = "bottom";
    ctx.font = `800 ${fsSub}px ${FONT_SANS}`;
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    ctx.shadowColor = "rgba(0,0,0,0.85)";
    ctx.shadowBlur = 8;
    ctx.fillText("Wans Studio", width - pad, height - pad);
    ctx.restore();
  }

  // Gambar End-Card Grafik Overlay di akhir Video Mix (semi-transparan di atas video, mirip referensi)
  function drawEndCardFrame(ctx, width, height, clip, formObj, trackInfo, laserColor = "#22d3ee", progress = 1, baseVideoEl = null) {
    ctx.save();
    if (baseVideoEl && baseVideoEl.videoWidth && baseVideoEl.videoHeight) {
      ctx.drawImage(baseVideoEl, 0, 0, width, height);
    }
    const alpha = clamp(progress * 2.6, 0, 1);
    ctx.fillStyle = `rgba(7, 12, 24, ${0.68 * alpha})`;
    ctx.fillRect(0, 0, width, height);

    ctx.globalAlpha = alpha;
    const pad = Math.round(width * 0.065);
    const cardW = width - pad * 2;
    const cardH = Math.min(Math.round(height * 0.56), Math.round(cardW * 1.05));
    const cardX = pad;
    const cardY = Math.round((height - cardH) * 0.5);

    roundRectPath(ctx, cardX, cardY, cardW, cardH, 28);
    ctx.fillStyle = "rgba(15, 23, 42, 0.86)";
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = hexToRgba(laserColor, 0.65);
    ctx.stroke();

    const minDim = Math.min(cardW, cardH);
    const cx = width / 2;
    const score = formObj?.score != null ? clamp(Number(formObj.score), 0, 100) : 0;
    const animScore = Math.round(score * clamp(progress * 1.9, 0, 1));

    // Judul & Grade
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.font = `800 ${Math.round(minDim * 0.062)}px ${FONT_SANS}`;
    ctx.fillStyle = "#f8fafc";
    ctx.fillText("Wans Form Analyzer", cardX + 28, cardY + 26);

    const metaStr = [clip?.event_name, clip?.spot_name].filter(Boolean).join(" · ");
    if (metaStr) {
      ctx.font = `600 ${Math.round(minDim * 0.038)}px ${FONT_SANS}`;
      ctx.fillStyle = "#94a3b8";
      ctx.fillText(metaStr, cardX + 28, cardY + 26 + Math.round(minDim * 0.072));
    }

    if (formObj?.grade) {
      ctx.textAlign = "right";
      ctx.font = `800 ${Math.round(minDim * 0.04)}px ${FONT_SANS}`;
      ctx.fillStyle = laserColor;
      ctx.fillText(String(formObj.grade).toUpperCase(), cardX + cardW - 28, cardY + 34);
    }

    // Score Ring + Sub-bars
    const ringR = Math.round(minDim * 0.165);
    const ringCx = cardX + 28 + ringR + 8;
    const ringCy = cardY + Math.round(cardH * 0.43);

    ctx.beginPath();
    ctx.arc(ringCx, ringCy, ringR, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(148,163,184,0.22)";
    ctx.lineWidth = Math.max(8, ringR * 0.17);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(ringCx, ringCy, ringR, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * animScore) / 100);
    ctx.strokeStyle = laserColor;
    ctx.lineWidth = Math.max(8, ringR * 0.17);
    ctx.lineCap = "round";
    ctx.stroke();

    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `900 ${Math.round(ringR * 0.72)}px ${FONT_SANS}`;
    ctx.fillStyle = "#ffffff";
    ctx.fillText(String(animScore), ringCx, ringCy - ringR * 0.12);
    ctx.font = `700 ${Math.round(ringR * 0.26)}px ${FONT_SANS}`;
    ctx.fillStyle = "#94a3b8";
    ctx.fillText("/ 100", ringCx, ringCy + ringR * 0.42);

    const bars = [
      ["Symmetry", formObj?.sym],
      ["Stability", formObj?.stab],
      ["Knee Score", formObj?.knee_score ?? formObj?.elbow_score]
    ].filter((x) => x[1] != null);

    const bx = ringCx + ringR + 34;
    const bw = Math.max(120, cardX + cardW - 28 - bx);
    let by = ringCy - Math.round(ringR * 0.85);
    bars.forEach(([lbl, val]) => {
      const pct = clamp(Number(val) * clamp(progress * 1.9, 0, 1), 0, 100);
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.font = `700 ${Math.round(minDim * 0.04)}px ${FONT_SANS}`;
      ctx.fillStyle = "#e2e8f0";
      ctx.fillText(lbl, bx, by);
      ctx.textAlign = "right";
      ctx.fillStyle = "#ffffff";
      ctx.fillText(`${Math.round(pct)}%`, bx + bw, by);

      roundRectPath(ctx, bx, by + Math.round(minDim * 0.056), bw, 12, 6);
      ctx.fillStyle = "rgba(148,163,184,0.22)";
      ctx.fill();
      roundRectPath(ctx, bx, by + Math.round(minDim * 0.056), Math.max(14, (bw * pct) / 100), 12, 6);
      ctx.fillStyle = laserColor;
      ctx.fill();
      by += Math.round(minDim * 0.14);
    });

    // 3 metrik bawah di dalam card
    const kpis = [];
    if (formObj?.cadence_est != null) kpis.push(["CADENCE", `${formObj.cadence_est} spm`]);
    if (formObj?.lean != null) kpis.push(["LEAN", `${formObj.lean}°`]);
    if (trackInfo?.spotPaceText || trackInfo?.avgPaceText) kpis.push(["PACE", trackInfo.spotPaceText || trackInfo.avgPaceText]);
    else if (formObj?.knee != null) kpis.push(["KNEE", `${formObj.knee}°`]);
    if (kpis.length < 3 && formObj?.elbow != null) kpis.push(["ELBOW", `${formObj.elbow}°`]);

    const ky = cardY + cardH - Math.round(minDim * 0.24);
    const kCols = Math.max(1, kpis.length);
    const kColW = (cardW - 56) / kCols;
    kpis.slice(0, 3).forEach(([k, v], i) => {
      const kx = cardX + 28 + i * kColW;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.font = `700 ${Math.round(minDim * 0.033)}px ${FONT_SANS}`;
      ctx.fillStyle = "#94a3b8";
      ctx.fillText(k, kx, ky);
      ctx.font = `900 ${Math.round(minDim * 0.058)}px ${FONT_SANS}`;
      ctx.fillStyle = "#ffffff";
      ctx.fillText(v, kx, ky + Math.round(minDim * 0.042));
    });

    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.font = `800 ${Math.round(minDim * 0.042)}px ${FONT_SANS}`;
    ctx.fillStyle = laserColor;
    ctx.fillText("Wans Studio", cx, cardY + cardH - 16);
    ctx.restore();
  }

  function pickSupportedVideoMimeType() {
    if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
      return "";
    }
    const candidates = [
      "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
      "video/mp4",
      "video/webm;codecs=vp9,opus",
      "video/webm;codecs=vp8,opus",
      "video/webm"
    ];
    for (const mime of candidates) {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    }
    return "";
  }

  // Ekspor Video Mix (Video + Tech Skeleton Overlay + HUD + Optional End-Card)
  async function exportVideoMix(videoEl, v2Json, clip, formObj, trackInfo, opts = {}, onProgress = null) {
    if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) {
      throw new Error("Video belum siap diputar. Tunggu video termuat lalu coba lagi.");
    }
    if (typeof MediaRecorder === "undefined") {
      throw new Error("Browser ini belum mendukung perekaman Video Mix (MediaRecorder). Gunakan Chrome/Edge terbaru.");
    }

    // Skala kanvas maks 1080px sisi panjang agar tajam namun tetap mulus 30fps di browser
    const maxEdge = 1080;
    let cw = videoEl.videoWidth;
    let ch = videoEl.videoHeight;
    if (Math.max(cw, ch) > maxEdge) {
      const ratio = maxEdge / Math.max(cw, ch);
      cw = Math.round((cw * ratio) / 2) * 2;
      ch = Math.round((ch * ratio) / 2) * 2;
    }

    const canvas = document.createElement("canvas");
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext("2d");

    const mimeType = pickSupportedVideoMimeType();
    const mixFps = opts.fps === 30 ? 30 : 24;
    const mixBps = Number(opts.videoBitsPerSecond) || 4500000;
    const stream = canvas.captureStream(mixFps);
    const chunks = [];
    const recOpts = mimeType ? { mimeType, videoBitsPerSecond: mixBps } : { videoBitsPerSecond: mixBps };
    const recorder = new MediaRecorder(stream, recOpts);
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };

    const wasPaused = videoEl.paused;
    const prevTime = videoEl.currentTime;
    const prevLoop = videoEl.loop;
    const prevMuted = videoEl.muted;
    const prevRate = videoEl.playbackRate;

    videoEl.loop = false;
    videoEl.muted = true;
    videoEl.playbackRate = 1.0;

    let cancelled = false;
    const cancelHandle = {
      cancel: () => {
        cancelled = true;
        try { videoEl.pause(); } catch {}
        try { if (recorder.state !== "inactive") recorder.stop(); } catch {}
      }
    };
    if (typeof opts.onRegisterCancel === "function") {
      opts.onRegisterCancel(cancelHandle);
    }

    const endCardEnabled = Boolean(opts.includeEndCard && v2Json?.end_card?.enabled !== false);
    const endCardDur = endCardEnabled ? clamp(Number(v2Json?.end_card?.duration_sec || 3.0), 1.5, 5.0) : 0;
    const totalDur = Math.max(0.5, Number(videoEl.duration || v2Json?.duration_sec || 1)) + endCardDur;

    return new Promise((resolve, reject) => {
      recorder.onerror = (e) => reject(new Error(e?.error?.message || "Gagal merekam Video Mix."));
      recorder.onstop = () => {
        videoEl.loop = prevLoop;
        videoEl.muted = prevMuted;
        videoEl.playbackRate = prevRate;
        try { videoEl.currentTime = prevTime; } catch {}
        if (wasPaused) videoEl.pause();

        if (cancelled) {
          reject(new Error("Ekspor Video Mix dibatalkan."));
          return;
        }
        const blobType = mimeType || "video/webm";
        const ext = blobType.includes("mp4") ? "mp4" : "webm";
        const blob = new Blob(chunks, { type: blobType });
        resolve({ blob, ext, mimeType: blobType });
      };

      const renderFrame = () => {
        if (cancelled) return;
        ctx.clearRect(0, 0, cw, ch);
        ctx.drawImage(videoEl, 0, 0, cw, ch);

        if (v2Json && opts.showSkeleton !== false) {
          const mapped = mapVideoTimeToSourceSec(
            videoEl.currentTime,
            videoEl.duration,
            v2Json,
            opts.syncMode || "auto",
            opts.offsetSec || 0
          );
          drawTechSkeletonOverlay(ctx, cw, ch, v2Json, mapped.srcTimeSec, opts);
        }
        if (opts.showHud !== false && formObj) {
          drawCompactVideoHud(ctx, cw, ch, clip, formObj, trackInfo, opts.laserColor || v2Json?.style?.laser_color || "#22d3ee");
        }
        if (typeof onProgress === "function") {
          onProgress(clamp(Math.round((videoEl.currentTime / totalDur) * 100), 1, 98), "Merekam video + overlay...");
        }
        if (!videoEl.ended && !videoEl.paused) {
          requestAnimationFrame(renderFrame);
        }
      };

      const runEndCardThenStop = () => {
        if (cancelled) return;
        if (!endCardEnabled || endCardDur <= 0) {
          if (typeof onProgress === "function") onProgress(100, "Menyimpan file...");
          if (recorder.state !== "inactive") recorder.stop();
          return;
        }
        const startMs = performance.now();
        const durMs = endCardDur * 1000;
        const pumpEndCard = (nowMs) => {
          if (cancelled) return;
          const elapsed = nowMs - startMs;
          const p = clamp(elapsed / durMs, 0, 1);
          drawEndCardFrame(
            ctx,
            cw,
            ch,
            clip,
            formObj,
            trackInfo,
            opts.laserColor || v2Json?.style?.laser_color || "#22d3ee",
            p,
            videoEl
          );
          if (typeof onProgress === "function") {
            const pct = clamp(Math.round(((Number(videoEl.duration || 0) + elapsed / 1000) / totalDur) * 100), 80, 99);
            onProgress(pct, "Menambahkan End-Card Wans Studio...");
          }
          if (elapsed < durMs) {
            requestAnimationFrame(pumpEndCard);
          } else {
            if (typeof onProgress === "function") onProgress(100, "Menyimpan file...");
            if (recorder.state !== "inactive") recorder.stop();
          }
        };
        requestAnimationFrame(pumpEndCard);
      };

      const onEnded = () => {
        videoEl.removeEventListener("ended", onEnded);
        runEndCardThenStop();
      };
      videoEl.addEventListener("ended", onEnded);

      const startRecording = () => {
        recorder.start(250);
        videoEl.play().then(() => {
          requestAnimationFrame(renderFrame);
        }).catch((err) => {
          videoEl.removeEventListener("ended", onEnded);
          try { if (recorder.state !== "inactive") recorder.stop(); } catch {}
          reject(new Error(`Gagal memutar video untuk ekspor: ${err.message}`));
        });
      };

      if (Math.abs(videoEl.currentTime) > 0.05) {
        const onSeeked = () => {
          videoEl.removeEventListener("seeked", onSeeked);
          startRecording();
        };
        videoEl.addEventListener("seeked", onSeeked);
        videoEl.currentTime = 0;
      } else {
        startRecording();
      }
    });
  }


  // ==================== FFMPEG.WASM ENGINE (ON-DEMAND PLUGIN + SMOOTH RENDER) ====================
  let _ffmpegInstance = null;
  let _ffmpegLoadingPromise = null;

  function loadScriptTagOnce(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${src}"]`);
      if (existing && existing.dataset.loaded === "1") {
        resolve();
        return;
      }
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = () => {
        s.dataset.loaded = "1";
        resolve();
      };
      s.onerror = () => reject(new Error(`Gagal mengunduh plugin FFmpeg: ${src}`));
      document.head.appendChild(s);
    });
  }

  async function ensureFfmpegWasmReady(onProgress = null) {
    if (_ffmpegInstance) return _ffmpegInstance;
    if (_ffmpegLoadingPromise) return _ffmpegLoadingPromise;

    _ffmpegLoadingPromise = (async () => {
      if (typeof onProgress === "function") onProgress(12, "Mengunduh plugin FFmpeg.wasm...");
      const bases = [
        "https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/umd/ffmpeg.js",
        "https://unpkg.com/@ffmpeg/ffmpeg@0.12.10/dist/umd/ffmpeg.js"
      ];
      let loaded = false;
      let lastErr = null;
      for (const b of bases) {
        try {
          await loadScriptTagOnce(b);
          loaded = true;
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!loaded) throw lastErr || new Error("Gagal memuat skrip FFmpeg.wasm.");

      const FFmpegGlobal = global.FFmpegWASM || global.FFmpeg;
      if (!FFmpegGlobal || !FFmpegGlobal.FFmpeg) {
        throw new Error("API FFmpeg.wasm tidak tersedia di browser ini.");
      }

      if (typeof onProgress === "function") onProgress(38, "Menyiapkan core WASM (~25 MB)...");
      const ff = new FFmpegGlobal.FFmpeg();
      const coreBases = [
        "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd",
        "https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd"
      ];

      let initialized = false;
      for (const cb of coreBases) {
        try {
          await ff.load({
            coreURL: `${cb}/ffmpeg-core.js`,
            wasmURL: `${cb}/ffmpeg-core.wasm`
          });
          initialized = true;
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!initialized) throw lastErr || new Error("Gagal menginisialisasi FFmpeg core WASM.");

      if (typeof onProgress === "function") onProgress(100, "Plugin FFmpeg siap!");
      _ffmpegInstance = ff;
      return ff;
    })().catch((err) => {
      _ffmpegLoadingPromise = null;
      throw err;
    });

    return _ffmpegLoadingPromise;
  }

  async function renderSkeletonVideoWithFfmpeg(videoEl, v2Json, clip, formObj, trackInfo, opts = {}, onProgress = null) {
    if (!videoEl || !videoEl.src) {
      throw new Error("Sumber video belum siap.");
    }
    const maxBytes = Number(opts.maxInputBytes || 140 * 1024 * 1024);

    // 1. Unduh / muat plugin FFmpeg.wasm (otomatis loading dulu)
    const ff = await ensureFfmpegWasmReady((pct, txt) => {
      if (typeof onProgress === "function") onProgress(Math.min(35, pct), txt);
    });

    // 2. Ambil video ke ArrayBuffer lokal (hindari stall chunk 2MB saat encode)
    if (typeof onProgress === "function") onProgress(40, "Mengambil video ke memori lokal...");
    const vResp = await fetch(videoEl.src);
    if (!vResp.ok) throw new Error(`Gagal mengambil video untuk FFmpeg (HTTP ${vResp.status}).`);
    const videoBuf = new Uint8Array(await vResp.arrayBuffer());
    if (videoBuf.byteLength > maxBytes) {
      throw new Error("Ukuran video terlalu besar untuk diproses di RAM HP (maks ~140 MB). Gunakan klip yang lebih pendek.");
    }

    // 3. Render PNG overlay frames / end-card untuk di-mix dengan FFmpeg
    const outW = opts.outWidth || 720;
    const outH = opts.outHeight || 1280;
    const fps = opts.fps === 30 ? 30 : 24;
    const durationSec = Math.max(1, Number(videoEl.duration || v2Json?.duration_sec || 8));
    const totalFrames = Math.min(Math.round(durationSec * fps), 240); // guard RAM browser

    const frameCanvas = document.createElement("canvas");
    frameCanvas.width = outW;
    frameCanvas.height = outH;
    const fCtx = frameCanvas.getContext("2d");

    const inputName = "input_video.mp4";
    const outName = "output_mix.mp4";
    await ff.writeFile(inputName, videoBuf);

    const laserColor = opts.laserColor || v2Json?.style?.laser_color || "#22d3ee";
    const drawOpts = { ...opts };

    // Render 1 overlay PNG transparan + End-Card PNG (hemat RAM dibanding ribuan PNG)
    const ovCanvas = document.createElement("canvas");
    ovCanvas.width = outW;
    ovCanvas.height = outH;
    const ovCtx = ovCanvas.getContext("2d");
    const midTime = durationSec * 0.5;
    if (v2Json && opts.showSkeleton !== false) {
      const mapped = mapVideoTimeToSourceSec(midTime, durationSec, v2Json, opts.syncMode || "auto", opts.offsetSec || 0);
      drawTechSkeletonOverlay(ovCtx, outW, outH, v2Json, mapped.srcTimeSec, drawOpts);
    }
    if (opts.showHud !== false && formObj) {
      drawCompactVideoHud(ovCtx, outW, outH, clip, formObj, trackInfo, laserColor);
    }
    const ovBlob = await new Promise((r) => ovCanvas.toBlob(r, "image/png"));
    if (ovBlob) {
      await ff.writeFile("overlay.png", new Uint8Array(await ovBlob.arrayBuffer()));
    }

    const endCardEnabled = Boolean(opts.includeEndCard && v2Json?.end_card?.enabled !== false);
    let hasEndCardPng = false;
    if (endCardEnabled) {
      const ecCanvas = document.createElement("canvas");
      ecCanvas.width = outW;
      ecCanvas.height = outH;
      const ecCtx = ecCanvas.getContext("2d");
      drawEndCardFrame(ecCtx, outW, outH, clip, formObj, trackInfo, laserColor, 1, null);
      const ecBlob = await new Promise((r) => ecCanvas.toBlob(r, "image/png"));
      if (ecBlob) {
        await ff.writeFile("endcard.png", new Uint8Array(await ecBlob.arrayBuffer()));
        hasEndCardPng = true;
      }
    }

    if (typeof onProgress === "function") onProgress(72, "FFmpeg sedang merender & mix video...");

    const crf = opts.mixQuality === "high" ? "21" : "25";
    const filterParts = [`[0:v]scale=${outW}:${outH}:force_original_aspect_ratio=decrease,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2,fps=${fps}[v0]`];
    let lastLabel = "v0";

    if (ovBlob) {
      filterParts.push(`[${lastLabel}][1:v]overlay=0:0:format=auto[v1]`);
      lastLabel = "v1";
    }

    const args = ["-i", inputName];
    if (ovBlob) args.push("-i", "overlay.png");
    if (hasEndCardPng) {
      const ecIdx = ovBlob ? 2 : 1;
      const ecDur = clamp(Number(v2Json?.end_card?.duration_sec || 2.5), 1.5, 4.0);
      args.push("-loop", "1", "-t", String(ecDur), "-i", "endcard.png");
      filterParts.push(`[${ecIdx}:v]scale=${outW}:${outH},fps=${fps},format=rgba[ec]`);
      filterParts.push(`[${lastLabel}][ec]concat=n=2:v=1:a=0[vout]`);
      lastLabel = "vout";
    } else {
      filterParts.push(`[${lastLabel}]copy[vout]`);
      lastLabel = "vout";
    }

    args.push(
      "-filter_complex", filterParts.join(";"),
      "-map", `[${lastLabel}]`,
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-crf", crf,
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      "-an",
      outName
    );

    try {
      await ff.exec(args);
    } catch {
      // Fallback codec bila libx264 tidak tersedia di build WASM
      const fbArgs = [
        "-i", inputName,
        "-vf", `scale=${outW}:${outH}:force_original_aspect_ratio=decrease,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2,fps=${fps}`,
        "-c:v", "mpeg4",
        "-q:v", "5",
        "-an",
        "output_mix.mp4"
      ];
      await ff.exec(fbArgs);
    }

    if (typeof onProgress === "function") onProgress(94, "Menyiapkan file hasil...");
    const outData = await ff.readFile("output_mix.mp4");
    const blob = new Blob([outData.buffer], { type: "video/mp4" });

    try { await ff.deleteFile(inputName); } catch {}
    try { if (ovBlob) await ff.deleteFile("overlay.png"); } catch {}
    try { if (hasEndCardPng) await ff.deleteFile("endcard.png"); } catch {}
    try { await ff.deleteFile("output_mix.mp4"); } catch {}

    if (typeof onProgress === "function") onProgress(100, "Selesai!");
    return { blob, ext: "mp4", framesRendered: totalFrames };
  }

  global.WansFormAnalyzerV2 = {
    COCO_BONES,
    getTracksStats,
    mapVideoTimeToSourceSec,
    sampleInterpolatedTrack,
    drawTechSkeletonOverlay,
    drawCompactVideoHud,
    drawEndCardFrame,
    exportVideoMix,
    ensureFfmpegWasmReady,
    renderSkeletonVideoWithFfmpeg
  };
})(window);
