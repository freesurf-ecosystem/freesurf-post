-- FreeSurf Post — Metrics. Run in the Supabase SQL editor (safe to re-run; keeps all counts).
-- Updated 2027-01-01: more "How did you find us?" answers.
--
-- One bird's-eye view of Post's monthly numbers, all aggregated, nothing per person:
--   - Signup sources: the "How did you find us?" answer, referrer hostname, ?ref= tag and
--     landing path, kept only as monthly counts.
--   - Post volume: sends per platform from post_posts.results, split by route
--     (via "bundle" = counts toward the bundle.social plan; "direct" = our own API keys).
--   - Failures by reason.
--
-- Read (SQL editor only; the app and the public API can't read these):
--   SELECT * FROM post_metrics_summary WHERE month = date_trunc('month', now())::date;
--   SELECT * FROM post_metrics_monthly WHERE metric = 'bundle_sent' ORDER BY month DESC, count DESC;
--   SELECT value AS reason, count FROM post_metrics_monthly
--   WHERE metric = 'failure_reason' AND month = date_trunc('month', now())::date
--   ORDER BY count DESC;
--
-- Metrics:
--   signup_answer, signup_referrer, signup_ref, signup_landing  (value = the answer / source)
--   bundle_sent, bundle_failed, direct_sent, direct_failed      (value = platform)
--   failure_reason                                              (value = "platform: error")
--
-- Support lookup (not a metric; per post, for helping a user whose posts fail):
--   SELECT p.id, p.user_id, coalesce(p.posted_at, p.updated_at) AS at,
--          r->>'platform' AS platform, r->>'error' AS error
--   FROM post_posts p, jsonb_array_elements(
--     CASE WHEN jsonb_typeof(p.results) = 'array' THEN p.results ELSE '[]'::jsonb END) r
--   WHERE NOT coalesce((r->>'success')::boolean, false)
--     AND coalesce(p.posted_at, p.updated_at) > now() - interval '7 days'
--   ORDER BY at DESC;
--
-- Limits: deleted posts and deleted accounts drop out of the post counts. Check
-- bundle.social's own dashboard for the number they bill on.

-- ============================================================================
-- Cleanup: earlier versions (empty; never written to)
-- ============================================================================
DROP VIEW IF EXISTS metrics_summary;
DROP VIEW IF EXISTS metrics_monthly;
DROP FUNCTION IF EXISTS record_signup_source(TEXT, TEXT, TEXT, TEXT, TEXT);
DROP TABLE IF EXISTS signup_source_counts;
DROP TABLE IF EXISTS signup_source_counted;

-- ============================================================================
-- Signup sources: monthly counts only
-- ============================================================================
-- No row per person and no per-signup timestamps, so an answer can't be matched to an
-- account. Each kind is counted separately (no combinations), so a rare answer can't be
-- narrowed down by pairing it with a rare referrer or landing page.

CREATE TABLE IF NOT EXISTS post_signup_source_counts (
  month DATE    NOT NULL,              -- first day of the month
  kind  TEXT    NOT NULL CHECK (kind IN ('answer', 'referrer', 'ref', 'landing')),
  value TEXT    NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (month, kind, value)
);

-- "Already counted" lives on the account as a flag in its app metadata
-- (auth.users.raw_app_meta_data -> post_source_counted), which only the server can set.
-- It holds no answer, so no extra table is needed.
DROP TABLE IF EXISTS post_signup_source_counted;

-- RLS on with no policies: the app can't read or write the counts directly.
-- The only way in is record_post_signup_source() below.
ALTER TABLE post_signup_source_counts ENABLE ROW LEVEL SECURITY;

-- Removes a five-value draft of this function, if it was ever run.
DROP FUNCTION IF EXISTS record_post_signup_source(TEXT, TEXT, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION record_post_signup_source(
  p_answer TEXT,
  p_referrer TEXT,
  p_ref TEXT,
  p_landing TEXT
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid UUID := auth.uid();
  m DATE := date_trunc('month', now())::date;
  v_answer TEXT;
  v_referrer TEXT;
  v_ref TEXT;
  v_landing TEXT;
BEGIN
  IF uid IS NULL THEN
    RETURN;
  END IF;

  -- Count each account once: set the flag, and stop if it was already set.
  UPDATE auth.users
  SET raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"post_source_counted": true}'::jsonb
  WHERE id = uid
    AND NOT coalesce((raw_app_meta_data->>'post_source_counted')::boolean, false);
  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Only known dropdown values; anything else counts as skipped.
  v_answer := CASE
    WHEN p_answer IN ('google', 'reddit', 'youtube', 'tiktok', 'instagram',
                      'linkedin', 'x', 'ai_assistant', 'facebook', 'referral',
                      'app_store', 'github', 'website', 'other') THEN p_answer
    ELSE '(skipped)'
  END;

  -- Hostname only.
  v_referrer := lower(left(coalesce(p_referrer, ''), 100));
  IF v_referrer = '' THEN
    v_referrer := '(direct)';
  ELSIF v_referrer !~ '^[a-z0-9.-]+$' THEN
    v_referrer := '(other)';
  END IF;

  -- Short campaign tag.
  v_ref := left(coalesce(p_ref, ''), 64);
  IF v_ref = '' THEN
    v_ref := '(none)';
  ELSIF v_ref !~ '^[A-Za-z0-9_.-]+$' THEN
    v_ref := '(other)';
  END IF;

  -- Path only, no query string.
  v_landing := left(coalesce(p_landing, ''), 200);
  IF v_landing = '' OR left(v_landing, 1) <> '/' OR v_landing ~ '[?#]' THEN
    v_landing := '(unknown)';
  END IF;

  INSERT INTO post_signup_source_counts (month, kind, value, count) VALUES
    (m, 'answer',   v_answer,   1),
    (m, 'referrer', v_referrer, 1),
    (m, 'ref',      v_ref,      1),
    (m, 'landing',  v_landing,  1)
  ON CONFLICT (month, kind, value)
  DO UPDATE SET count = post_signup_source_counts.count + 1;
END;
$$;

REVOKE ALL ON FUNCTION record_post_signup_source(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION record_post_signup_source(TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- ============================================================================
-- Views: one place to look
-- ============================================================================
-- security_invoker: the views run with the reader's permissions, so they never expose
-- more than the underlying tables do. Access is also revoked from the app's roles below.

-- Every metric, broken down by value (answer, source, platform or failure reason).
CREATE OR REPLACE VIEW post_metrics_monthly WITH (security_invoker = true) AS
SELECT
  month,
  'signup_' || kind AS metric,
  value,
  count::bigint AS count
FROM post_signup_source_counts

UNION ALL

SELECT
  date_trunc('month', coalesce(p.posted_at, p.updated_at))::date AS month,
  CASE WHEN r->>'via' = 'bundle' THEN 'bundle_' ELSE 'direct_' END
    || CASE WHEN coalesce((r->>'success')::boolean, false) THEN 'sent' ELSE 'failed' END AS metric,
  coalesce(r->>'platform', '(unknown)') AS value,
  count(*) AS count
FROM post_posts p
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(p.results) = 'array' THEN p.results ELSE '[]'::jsonb END
) AS r
GROUP BY 1, 2, 3

UNION ALL

-- Why sends fail, e.g. "instagram: Some of the uploads no longer exist: <id>".
-- IDs are replaced with <id> so the same error groups together.
SELECT
  date_trunc('month', coalesce(p.posted_at, p.updated_at))::date AS month,
  'failure_reason' AS metric,
  coalesce(r->>'platform', '(unknown)') || ': ' || left(
    regexp_replace(coalesce(r->>'error', '(no message)'),
      '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '<id>', 'gi'),
    150) AS value,
  count(*) AS count
FROM post_posts p
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(p.results) = 'array' THEN p.results ELSE '[]'::jsonb END
) AS r
WHERE NOT coalesce((r->>'success')::boolean, false)
GROUP BY 1, 2, 3;

-- One line per metric per month: the bird's-eye view.
-- Signup metrics all total the same (one count per signup per kind); read signup_answer.
CREATE OR REPLACE VIEW post_metrics_summary WITH (security_invoker = true) AS
SELECT month, metric, sum(count)::bigint AS total
FROM post_metrics_monthly
GROUP BY 1, 2
ORDER BY month DESC, metric;

REVOKE ALL ON post_metrics_monthly, post_metrics_summary FROM PUBLIC, anon, authenticated;
