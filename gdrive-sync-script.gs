/**
 * ============================================================================
 * WANS RUN TRACKER v12.0 — GOOGLE APPS SCRIPT (SYNC VIDEO BIB + LINK WA/IG/FOTOYU)
 * ============================================================================
 * Ada 2 fungsi yang bisa kamu pilih di dropdown toolbar atas lalu klik "Run":
 *
 * 1) syncSocialLinksOnly()
 *    -> Hanya memperbarui tombol CP WhatsApp, Instagram, dan FotoYu di Website & Bot Telegram!
 *       Super cepat (< 1 detik), tidak perlu otak-atik GitHub atau folder Drive.
 *       (Kosongkan nilainya menjadi "" jika ingin menyembunyikan salah satu tombol.)
 *
 * 2) syncFolderToWansTracker()
 *    -> Memindai folder Google Drive berisi video preview BIB, meng-index semua No BIB
 *       ke website, sekaligus ikut memperbarui SOCIAL_LINKS jika SYNC_SOCIAL_ON_RUN = true.
 */

// ============================================================================
// A. KONFIGURASI UTAMA (Cukup isi WEB_URL & VG_TOKEN sekali saja)
// ============================================================================
const CONFIG = {
  WEB_URL: "https://wans-run-tracker.vercel.app",
  VG_TOKEN: "TEMPEL_TOKEN_SINKRONISASI_DARI_WEB_VIDEOGRAFER",

  // Pengaturan Event Video Google Drive (untuk fungsi syncFolderToWansTracker)
  FOLDER_URL: "https://drive.google.com/drive/folders/TEMPEL_ID_FOLDER_GOOGLE_DRIVE",
  EVENT_NAME: "Nama Event Lari 2026",
  EVENT_DATE: "2026-11-29", // Format YYYY-MM-DD
  GPHOTO_URL: "",           // Opsional: link album Google Foto event (cadangan cari manual)
  NOTE: "Preview video @wans_visual",
  AUTO_PUBLIC_SHARE: true,  // Otomatis set folder jadi "Siapa saja yang memiliki link dapat melihat"
  INCLUDE_SUBFOLDERS: true, // Ikut scan subfolder di dalamnya jika ada
  REPLACE_OLD_DATA: false,  // Ubah ke true jika ingin reset data lama event ini sebelum sync ulang
  SYNC_SOCIAL_ON_RUN: true  // Ikut perbarui link WA/IG/FotoYu saat menjalankan syncFolderToWansTracker
};

// ============================================================================
// B. LINK CP WHATSAPP, INSTAGRAM & FOTOYU (Ubah kapan saja -> Run syncSocialLinksOnly)
// ============================================================================
const SOCIAL_LINKS = {
  WA_NUMBER: "6285159121533", // Format 628xxx (kosongkan "" untuk sembunyikan tombol WA)
  WA_LABEL: "CP WhatsApp",
  WA_GENERAL_TEXT: "Halo kak @wans_visual, mau tanya info dokumentasi lari ya 🙌",
  WA_ORDER_TEMPLATE: "Halo kak mau order foto/video dengan kode : *{CODE}* - {EVENT}",

  IG_URL: "https://instagram.com/wans_visual", // Kosongkan "" untuk sembunyikan tombol IG
  IG_LABEL: "Instagram",

  FOTOYU_URL: "https://www.fotoyu.com/wans_visual", // Tempel link profil FotoYu kamu (kosongkan "" untuk sembunyikan)
  FOTOYU_LABEL: "FotoYu"
};

// ============================================================================
// FUNGSI 1: UPDATE LINK WA, INSTAGRAM & FOTOYU SAJA (1-KLIK)
// ============================================================================
function syncSocialLinksOnly() {
  if (!CONFIG.VG_TOKEN || CONFIG.VG_TOKEN.indexOf("TEMPEL_") === 0) {
    throw new Error("Isi CONFIG.VG_TOKEN terlebih dahulu (salin dari Website Mode Videografer -> Cek BIB -> Salin Token Sync).");
  }

  const endpoint = CONFIG.WEB_URL.replace(/\/+$/, "") + "/api/app?route=vg-social-sync";
  const payload = {
    token: CONFIG.VG_TOKEN,
    social_links: SOCIAL_LINKS
  };

  const resp = UrlFetchApp.fetch(endpoint, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  const code = resp.getResponseCode();
  const text = resp.getContentText();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error("Respon server tidak valid (HTTP " + code + "): " + text.slice(0, 200));
  }

  if (code !== 200 || !json.ok) {
    throw new Error("Gagal update link sosial: " + (json.error || json.detail || text));
  }

  const s = json.social_links || {};
  Logger.log("========================================");
  Logger.log("✅ BERHASIL UPDATE LINK CP WA / IG / FOTOYU!");
  Logger.log("• CP WhatsApp : " + (s.wa_number || "(Disembunyikan)"));
  Logger.log("• Instagram   : " + (s.ig_url || "(Disembunyikan)"));
  Logger.log("• FotoYu      : " + (s.fotoyu_url || "(Disembunyikan)"));
  Logger.log("Langsung aktif di Website & Bot Telegram!");
}

// ============================================================================
// HELPER GOOGLE DRIVE
// ============================================================================
function extractFolderId_(input) {
  const s = String(input || "").trim();
  const m = s.match(/\/folders\/([A-Za-z0-9_-]{15,80})/i) || s.match(/[?&]id=([A-Za-z0-9_-]{15,80})/i);
  return m ? m[1] : s;
}

function isVideoFile_(file) {
  const mime = String(file.getMimeType() || "").toLowerCase();
  const name = String(file.getName() || "").toLowerCase();
  return (
    mime.indexOf("video/") === 0 ||
    /\.(mp4|mov|mkv|webm|m4v|avi)$/i.test(name)
  );
}

function collectVideoFiles_(folder, includeSubfolders, bucket) {
  const files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    if (!isVideoFile_(f)) continue;
    bucket.push({
      file_id: f.getId(),
      file_name: f.getName()
    });
  }

  if (includeSubfolders) {
    const subs = folder.getFolders();
    while (subs.hasNext()) {
      collectVideoFiles_(subs.next(), true, bucket);
    }
  }
}

// ============================================================================
// FUNGSI 2: SYNC FOLDER VIDEO EVENT GOOGLE DRIVE -> INDEX NO BIB WEBSITE
// ============================================================================
function syncFolderToWansTracker() {
  if (!CONFIG.VG_TOKEN || CONFIG.VG_TOKEN.indexOf("TEMPEL_") === 0) {
    throw new Error("Isi CONFIG.VG_TOKEN terlebih dahulu (salin dari Website Mode Videografer -> Kelola Galeri & BIB).");
  }

  const folderId = extractFolderId_(CONFIG.FOLDER_URL);
  if (!folderId || folderId.indexOf("TEMPEL_") === 0) {
    throw new Error("Isi CONFIG.FOLDER_URL dengan link atau ID folder Google Drive kamu.");
  }

  const folder = DriveApp.getFolderById(folderId);
  Logger.log("Membuka folder: " + folder.getName() + " (" + folderId + ")");

  if (CONFIG.AUTO_PUBLIC_SHARE) {
    try {
      folder.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      Logger.log("Akses folder diatur ke: Siapa saja yang memiliki link dapat melihat.");
    } catch (e) {
      Logger.log("Info sharing folder: " + e.message);
    }
  }

  const allVideos = [];
  collectVideoFiles_(folder, CONFIG.INCLUDE_SUBFOLDERS, allVideos);
  Logger.log("Total file video ditemukan: " + allVideos.length);

  if (allVideos.length === 0) {
    Logger.log("Tidak ada file video (.mp4/.mov) ditemukan di folder tersebut.");
    return;
  }

  const endpoint = CONFIG.WEB_URL.replace(/\/+$/, "") + "/api/app?route=vg-bib-sync";
  const BATCH_SIZE = 150;
  let totalSyncedFiles = 0;
  let totalBibRows = 0;
  let totalSkipped = 0;

  for (let i = 0; i < allVideos.length; i += BATCH_SIZE) {
    const batch = allVideos.slice(i, i + BATCH_SIZE);
    const payload = {
      token: CONFIG.VG_TOKEN,
      event_name: CONFIG.EVENT_NAME,
      event_date: CONFIG.EVENT_DATE,
      gdrive_folder_id: folderId,
      gdrive_folder_url: "https://drive.google.com/drive/folders/" + folderId,
      gphoto_url: CONFIG.GPHOTO_URL || "",
      note: CONFIG.NOTE,
      replace_existing: CONFIG.REPLACE_OLD_DATA && i === 0,
      social_links: CONFIG.SYNC_SOCIAL_ON_RUN && i === 0 ? SOCIAL_LINKS : undefined,
      files: batch
    };

    const resp = UrlFetchApp.fetch(endpoint, {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    const code = resp.getResponseCode();
    const text = resp.getContentText();
    let json = {};
    try {
      json = JSON.parse(text);
    } catch (err) {
      throw new Error("Respon server tidak valid (HTTP " + code + "): " + text.slice(0, 200));
    }

    if (code !== 200 || !json.ok) {
      throw new Error("Gagal sync batch " + (i / BATCH_SIZE + 1) + ": " + (json.error || json.detail || text));
    }

    totalSyncedFiles += Number(json.synced_files || 0);
    totalBibRows += Number(json.indexed_bib_rows || 0);
    totalSkipped += Number(json.skipped_no_bib || 0);

    Logger.log(
      "Batch " + (Math.floor(i / BATCH_SIZE) + 1) +
      " selesai -> Video: " + json.synced_files +
      ", Index BIB: " + json.indexed_bib_rows +
      ", Dilewati (tanpa BIB): " + json.skipped_no_bib
    );
  }

  Logger.log("========================================");
  Logger.log("SELESAI SYNC EVENT: " + CONFIG.EVENT_NAME);
  Logger.log("Total Video Ter-index : " + totalSyncedFiles);
  Logger.log("Total Baris Nomor BIB : " + totalBibRows);
  Logger.log("File Tanpa No BIB     : " + totalSkipped);
  Logger.log("Cek langsung di web   : " + CONFIG.WEB_URL + "/?open=bib");
}
