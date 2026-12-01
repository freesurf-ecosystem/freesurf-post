-- FreeSurf Post — Track when cached metrics were last refreshed.
-- =====================================================================
-- Additive migration; safe to re-run (idempotent via IF NOT EXISTS).
-- Run once in the Supabase SQL editor.

-- Timestamp of the most recent live metrics fetch for a post. Set by the
-- per-post "refresh" action (persistMetricsToRow) and the bulk analytics
-- refresh, whenever `metrics` is written. NULL until the first refresh.
ALTER TABLE post_posts ADD COLUMN IF NOT EXISTS metrics_updated_at TIMESTAMP WITH TIME ZONE;
