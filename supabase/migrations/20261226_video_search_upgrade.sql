-- ============================================================================
-- Wans Run Tracker v15.4 — Full SQL Migrasi (Event + Daily Bulanan + 128KB Sync + Track GPS + Kode File)
-- Aman dijalankan berulang (idempotent) & tidak menghapus data lama
-- ============================================================================

-- 0. Safeguard: pastikan tabel dasar bib_events & bib_videos sudah ada
CREATE TABLE IF NOT EXISTS public.bib_events (
  id bigserial PRIMARY KEY,
  telegram_id bigint,
  event_name text NOT NULL,
  event_date date,
  category text NOT NULL DEFAULT 'event',
  event_month text,
  gdrive_folder_id text,
  gdrive_folder_url text,
  gphoto_url text,
  note text,
  is_active boolean NOT NULL DEFAULT true,
  last_synced_at timestamptz,
  sync_summary jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.bib_videos (
  id bigserial PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES public.bib_events(id) ON DELETE CASCADE,
  bib_code text NOT NULL DEFAULT '',
  bib_digits text NOT NULL DEFAULT '',
  all_bibs text NOT NULL DEFAULT '',
  file_name text NOT NULL,
  gdrive_file_id text NOT NULL,
  captured_time text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, bib_code, gdrive_file_id)
);

-- 1. Pastikan kolom sync folder & kategori Daily Bulanan tersedia di bib_events
ALTER TABLE IF EXISTS public.bib_events
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'event',
  ADD COLUMN IF NOT EXISTS event_month text,
  ADD COLUMN IF NOT EXISTS gdrive_folder_id text,
  ADD COLUMN IF NOT EXISTS gdrive_folder_url text,
  ADD COLUMN IF NOT EXISTS gphoto_url text,
  ADD COLUMN IF NOT EXISTS note text,
  ADD COLUMN IF NOT EXISTS last_synced_at timestamptz,
  ADD COLUMN IF NOT EXISTS sync_summary jsonb;

UPDATE public.bib_events
SET event_month = to_char(event_date, 'YYYY-MM')
WHERE event_month IS NULL AND event_date IS NOT NULL;

UPDATE public.bib_events
SET category = 'event'
WHERE category IS NULL OR btrim(category) = '';

CREATE INDEX IF NOT EXISTS idx_bib_events_category_month
  ON public.bib_events (category, event_month DESC, event_date DESC);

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

-- 4. Index untuk pencarian cepat BIB (GIN), Track GPS, Galeri Drive, & Kode File FotoYu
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

-- 5. Segarkan schema cache PostgREST Supabase secara instan agar kolom baru langsung terbaca API
NOTIFY pgrst, 'reload schema';
