-- ============================================================================
-- Wans Run Tracker v15.0 — Upgrade Metadata Video, 1-Klik Sync 128KB, & Track Search
-- Non-destruktif: mempertahankan seluruh data bib_events & bib_videos yang sudah ada
-- ============================================================================

-- 1. Pastikan kolom sync folder tersedia di bib_events
ALTER TABLE IF EXISTS public.bib_events
  ADD COLUMN IF NOT EXISTS gdrive_folder_id text,
  ADD COLUMN IF NOT EXISTS gdrive_folder_url text,
  ADD COLUMN IF NOT EXISTS gphoto_url text,
  ADD COLUMN IF NOT EXISTS note text,
  ADD COLUMN IF NOT EXISTS last_synced_at timestamptz,
  ADD COLUMN IF NOT EXISTS sync_summary jsonb;

-- 2. Tambah kolom metadata MP4 (128 KB header & comment JSON Tauri) di bib_videos
ALTER TABLE IF EXISTS public.bib_videos
  ADD COLUMN IF NOT EXISTS bibs text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS orig_name text,
  ADD COLUMN IF NOT EXISTS spot_name text,
  ADD COLUMN IF NOT EXISTS folder_path text,
  ADD COLUMN IF NOT EXISTS recorded_at timestamptz,
  ADD COLUMN IF NOT EXISTS duration_sec double precision,
  ADD COLUMN IF NOT EXISTS lat double precision,
  ADD COLUMN IF NOT EXISTS lon double precision,
  ADD COLUMN IF NOT EXISTS file_size_bytes bigint,
  ADD COLUMN IF NOT EXISTS gdrive_modified_time timestamptz,
  ADD COLUMN IF NOT EXISTS raw_meta jsonb;

-- 3. Backfill kolom array bibs[] untuk baris lama yang sudah ada
UPDATE public.bib_videos
SET bibs = ARRAY(
  SELECT DISTINCT btrim(x)
  FROM unnest(string_to_array(COALESCE(NULLIF(all_bibs, ''), bib_code, ''), ',')) AS x
  WHERE btrim(x) <> ''
)
WHERE (bibs IS NULL OR cardinality(bibs) = 0)
  AND (COALESCE(all_bibs, '') <> '' OR COALESCE(bib_code, '') <> '');

-- 4. Index untuk pencarian cepat BIB (GIN), Track Lokasi (lat/lon + recorded_at), & Galeri Manual
CREATE INDEX IF NOT EXISTS idx_bib_videos_bibs_gin
  ON public.bib_videos USING GIN (bibs);

CREATE INDEX IF NOT EXISTS idx_bib_videos_event_recorded
  ON public.bib_videos (event_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_bib_videos_event_lat_lon
  ON public.bib_videos (event_id, lat, lon)
  WHERE lat IS NOT NULL AND lon IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_bib_videos_event_spot
  ON public.bib_videos (event_id, spot_name);

CREATE INDEX IF NOT EXISTS idx_bib_videos_event_gdrive
  ON public.bib_videos (event_id, gdrive_file_id);

CREATE INDEX IF NOT EXISTS idx_bib_videos_file_name_lower
  ON public.bib_videos (event_id, lower(file_name));

CREATE INDEX IF NOT EXISTS idx_bib_videos_orig_name_lower
  ON public.bib_videos (event_id, lower(orig_name))
  WHERE orig_name IS NOT NULL;
