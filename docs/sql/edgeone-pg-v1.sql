-- Qwerty Plus — EdgeOne Makers PostgreSQL Schema (sql-sync-v1)
-- Execute once in EdgeOne PostgreSQL SQL Editor (idempotent; safe to re-run).
-- All tables enable RLS with no public/anon policies so ONLY server-side
-- MY_PG_SECRET_KEY (service_role) inside Cloud Functions can access data.

-- 1. Control & auth KV store (accounts, sessions, rate limits, admin, idle, receipts)
-- Eliminates EdgeOne Blob LIST/GET overhead on auth/heartbeat paths.
CREATE TABLE IF NOT EXISTS public.qwerty_kv (
  key text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('json', 'bin')),
  json_val jsonb,
  bin_val text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_qwerty_kv_key_prefix
  ON public.qwerty_kv (key text_pattern_ops);

-- 2. Per-account SQL sync head (revision CAS, fingerprint, navigation, settings, daily sessions)
CREATE TABLE IF NOT EXISTS public.qwerty_sync_accounts (
  owner_id text PRIMARY KEY,
  revision bigint NOT NULL DEFAULT 0,
  next_seq bigint NOT NULL DEFAULT 0,
  logical_fingerprint text NOT NULL DEFAULT '',
  navigation jsonb NOT NULL DEFAULT '{"currentDict":"cet4","currentChapter":0}'::jsonb,
  settings jsonb NOT NULL DEFAULT '{"version":1,"values":{}}'::jsonb,
  learn_runtime jsonb NOT NULL DEFAULT '{"dailySessions":{}}'::jsonb,
  database_meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  word_record_count integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 3. Dedicated word-level review scheduling table keyed by (owner_id, dict, word)
CREATE TABLE IF NOT EXISTS public.qwerty_review_word_states (
  owner_id text NOT NULL,
  dict text NOT NULL,
  word text NOT NULL,
  seq bigint NOT NULL,
  next_review_at bigint NOT NULL DEFAULT 0,
  last_reviewed_at bigint NOT NULL DEFAULT 0,
  review_count integer NOT NULL DEFAULT 0,
  payload jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, dict, word)
);

CREATE INDEX IF NOT EXISTS idx_qwerty_review_states_seq
  ON public.qwerty_review_word_states (owner_id, seq);

CREATE INDEX IF NOT EXISTS idx_qwerty_review_states_due
  ON public.qwerty_review_word_states (owner_id, dict, next_review_at);

-- 4. Compact gzipped record chunks for wordRecords and 4 auxiliary Dexie tables
-- Initial 42,000-record imports pack into ~100-row chunks (~5-8 MB total);
-- daily incremental sync appends 1 tiny ~1-2 KB chunk without re-uploading history.
CREATE TABLE IF NOT EXISTS public.qwerty_sync_chunks (
  owner_id text NOT NULL,
  table_name text NOT NULL CHECK (table_name IN (
    'wordRecords', 'chapterRecords', 'reviewRecords',
    'achievementEvents', 'achievementStates'
  )),
  chunk_id text NOT NULL,
  seq bigint NOT NULL,
  record_count integer NOT NULL DEFAULT 0,
  payload_gz text NOT NULL,
  payload_sha256 text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, table_name, chunk_id)
);

CREATE INDEX IF NOT EXISTS idx_qwerty_sync_chunks_seq
  ON public.qwerty_sync_chunks (owner_id, seq);

-- 5. Staging tables for multi-batch initial imports (invisible until atomic commit RPC)
CREATE TABLE IF NOT EXISTS public.qwerty_sync_stage_chunks (
  owner_id text NOT NULL,
  request_id text NOT NULL,
  table_name text NOT NULL CHECK (table_name IN (
    'wordRecords', 'chapterRecords', 'reviewRecords',
    'achievementEvents', 'achievementStates'
  )),
  chunk_id text NOT NULL,
  record_count integer NOT NULL DEFAULT 0,
  payload_gz text NOT NULL,
  payload_sha256 text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, request_id, table_name, chunk_id)
);

CREATE TABLE IF NOT EXISTS public.qwerty_sync_stage_reviews (
  owner_id text NOT NULL,
  request_id text NOT NULL,
  dict text NOT NULL,
  word text NOT NULL,
  next_review_at bigint NOT NULL DEFAULT 0,
  last_reviewed_at bigint NOT NULL DEFAULT 0,
  review_count integer NOT NULL DEFAULT 0,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, request_id, dict, word)
);

-- 6. Idempotency receipts so lost-ACK commit retries settle without duplicating data
CREATE TABLE IF NOT EXISTS public.qwerty_sync_receipts (
  owner_id text NOT NULL,
  request_id text NOT NULL,
  body_sha256 text NOT NULL,
  revision bigint NOT NULL,
  seq bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, request_id)
);

-- Lock down all tables to service_role only (no anon/authenticated direct browser access)
ALTER TABLE public.qwerty_kv ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qwerty_sync_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qwerty_review_word_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qwerty_sync_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qwerty_sync_stage_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qwerty_sync_stage_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qwerty_sync_receipts ENABLE ROW LEVEL SECURITY;

-- 7. Atomic commit RPC: validates CAS revision, checks idempotency receipt,
-- promotes staged + inline chunks and review word states, and advances head revision.
CREATE OR REPLACE FUNCTION public.qwerty_sql_commit(
  p_owner_id text,
  p_request_id text,
  p_body_sha256 text,
  p_base_revision bigint,
  p_logical_fingerprint text,
  p_navigation jsonb,
  p_settings jsonb,
  p_learn_runtime jsonb,
  p_database_meta jsonb,
  p_word_record_count integer,
  p_inline_chunks jsonb DEFAULT '[]'::jsonb,
  p_review_states jsonb DEFAULT '[]'::jsonb,
  p_replace_all boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cur_rev bigint;
  v_cur_seq bigint;
  v_new_rev bigint;
  v_new_seq bigint;
  v_receipt record;
  v_staged_chunks integer := 0;
  v_staged_reviews integer := 0;
BEGIN
  IF p_owner_id IS NULL OR length(trim(p_owner_id)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_owner');
  END IF;

  INSERT INTO public.qwerty_sync_accounts (owner_id)
  VALUES (p_owner_id)
  ON CONFLICT (owner_id) DO NOTHING;

  SELECT revision, next_seq
    INTO v_cur_rev, v_cur_seq
    FROM public.qwerty_sync_accounts
   WHERE owner_id = p_owner_id
   FOR UPDATE;

  SELECT body_sha256, revision, seq
    INTO v_receipt
    FROM public.qwerty_sync_receipts
   WHERE owner_id = p_owner_id AND request_id = p_request_id;

  IF FOUND THEN
    IF v_receipt.body_sha256 = p_body_sha256 THEN
      RETURN jsonb_build_object(
        'ok', true,
        'status', 'replayed',
        'revision', v_receipt.revision,
        'seq', v_receipt.seq
      );
    ELSE
      RETURN jsonb_build_object(
        'ok', false,
        'error', 'request_id_conflict',
        'currentRevision', v_cur_rev,
        'currentSeq', v_cur_seq
      );
    END IF;
  END IF;

  IF v_cur_rev <> p_base_revision THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'stale_revision',
      'currentRevision', v_cur_rev,
      'currentSeq', v_cur_seq
    );
  END IF;

  v_new_rev := v_cur_rev + 1;
  v_new_seq := v_cur_seq + 1;

  IF p_replace_all THEN
    DELETE FROM public.qwerty_sync_chunks WHERE owner_id = p_owner_id;
    DELETE FROM public.qwerty_review_word_states WHERE owner_id = p_owner_id;
  END IF;

  -- Promote staged chunks for this request
  INSERT INTO public.qwerty_sync_chunks (
    owner_id, table_name, chunk_id, seq, record_count, payload_gz, payload_sha256, updated_at
  )
  SELECT
    owner_id, table_name, chunk_id, v_new_seq, record_count, payload_gz, payload_sha256, now()
  FROM public.qwerty_sync_stage_chunks
  WHERE owner_id = p_owner_id AND request_id = p_request_id
  ON CONFLICT (owner_id, table_name, chunk_id) DO UPDATE SET
    seq = EXCLUDED.seq,
    record_count = EXCLUDED.record_count,
    payload_gz = EXCLUDED.payload_gz,
    payload_sha256 = EXCLUDED.payload_sha256,
    updated_at = now();
  GET DIAGNOSTICS v_staged_chunks = ROW_COUNT;

  -- Promote staged review word states for this request
  INSERT INTO public.qwerty_review_word_states (
    owner_id, dict, word, seq, next_review_at, last_reviewed_at, review_count, payload, updated_at
  )
  SELECT
    owner_id, dict, word, v_new_seq, next_review_at, last_reviewed_at, review_count, payload, now()
  FROM public.qwerty_sync_stage_reviews
  WHERE owner_id = p_owner_id AND request_id = p_request_id
  ON CONFLICT (owner_id, dict, word) DO UPDATE SET
    seq = EXCLUDED.seq,
    next_review_at = EXCLUDED.next_review_at,
    last_reviewed_at = EXCLUDED.last_reviewed_at,
    review_count = EXCLUDED.review_count,
    payload = EXCLUDED.payload,
    updated_at = now();
  GET DIAGNOSTICS v_staged_reviews = ROW_COUNT;

  -- Apply inline incremental chunks (single-request fast path)
  IF p_inline_chunks IS NOT NULL AND jsonb_typeof(p_inline_chunks) = 'array' AND jsonb_array_length(p_inline_chunks) > 0 THEN
    INSERT INTO public.qwerty_sync_chunks (
      owner_id, table_name, chunk_id, seq, record_count, payload_gz, payload_sha256, updated_at
    )
    SELECT
      p_owner_id,
      x.table_name,
      x.chunk_id,
      v_new_seq,
      COALESCE(x.record_count, 0),
      x.payload_gz,
      x.payload_sha256,
      now()
    FROM jsonb_to_recordset(p_inline_chunks) AS x(
      table_name text,
      chunk_id text,
      record_count integer,
      payload_gz text,
      payload_sha256 text
    )
    ON CONFLICT (owner_id, table_name, chunk_id) DO UPDATE SET
      seq = EXCLUDED.seq,
      record_count = EXCLUDED.record_count,
      payload_gz = EXCLUDED.payload_gz,
      payload_sha256 = EXCLUDED.payload_sha256,
      updated_at = now();
  END IF;

  -- Apply inline review word state updates keyed by (owner_id, dict, word)
  IF p_review_states IS NOT NULL AND jsonb_typeof(p_review_states) = 'array' AND jsonb_array_length(p_review_states) > 0 THEN
    INSERT INTO public.qwerty_review_word_states (
      owner_id, dict, word, seq, next_review_at, last_reviewed_at, review_count, payload, updated_at
    )
    SELECT
      p_owner_id,
      x.dict,
      x.word,
      v_new_seq,
      COALESCE(x.next_review_at, 0),
      COALESCE(x.last_reviewed_at, 0),
      COALESCE(x.review_count, 0),
      x.payload,
      now()
    FROM jsonb_to_recordset(p_review_states) AS x(
      dict text,
      word text,
      next_review_at bigint,
      last_reviewed_at bigint,
      review_count integer,
      payload jsonb
    )
    ON CONFLICT (owner_id, dict, word) DO UPDATE SET
      seq = EXCLUDED.seq,
      next_review_at = EXCLUDED.next_review_at,
      last_reviewed_at = EXCLUDED.last_reviewed_at,
      review_count = EXCLUDED.review_count,
      payload = EXCLUDED.payload,
      updated_at = now();
  END IF;

  UPDATE public.qwerty_sync_accounts
     SET revision = v_new_rev,
         next_seq = v_new_seq,
         logical_fingerprint = p_logical_fingerprint,
         navigation = COALESCE(p_navigation, navigation),
         settings = COALESCE(p_settings, settings),
         learn_runtime = COALESCE(p_learn_runtime, learn_runtime),
         database_meta = COALESCE(p_database_meta, database_meta),
         word_record_count = COALESCE(p_word_record_count, word_record_count),
         updated_at = now()
   WHERE owner_id = p_owner_id;

  INSERT INTO public.qwerty_sync_receipts (owner_id, request_id, body_sha256, revision, seq)
  VALUES (p_owner_id, p_request_id, p_body_sha256, v_new_rev, v_new_seq);

  DELETE FROM public.qwerty_sync_stage_chunks
   WHERE owner_id = p_owner_id AND request_id = p_request_id;
  DELETE FROM public.qwerty_sync_stage_reviews
   WHERE owner_id = p_owner_id AND request_id = p_request_id;

  -- Keep receipt table bounded to the latest 64 commits per account
  DELETE FROM public.qwerty_sync_receipts
   WHERE owner_id = p_owner_id
     AND request_id NOT IN (
       SELECT request_id
         FROM public.qwerty_sync_receipts
        WHERE owner_id = p_owner_id
        ORDER BY revision DESC
        LIMIT 64
     );

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'committed',
    'revision', v_new_rev,
    'seq', v_new_seq,
    'stagedChunks', v_staged_chunks,
    'stagedReviews', v_staged_reviews
  );
END;
$$;

-- 8. Atomic account erasure RPC for DELETE /api/auth/account
CREATE OR REPLACE FUNCTION public.qwerty_sql_delete_account(p_owner_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_chunks integer := 0;
  v_reviews integer := 0;
BEGIN
  DELETE FROM public.qwerty_sync_stage_chunks WHERE owner_id = p_owner_id;
  DELETE FROM public.qwerty_sync_stage_reviews WHERE owner_id = p_owner_id;
  DELETE FROM public.qwerty_sync_receipts WHERE owner_id = p_owner_id;
  DELETE FROM public.qwerty_sync_chunks WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_chunks = ROW_COUNT;
  DELETE FROM public.qwerty_review_word_states WHERE owner_id = p_owner_id;
  GET DIAGNOSTICS v_reviews = ROW_COUNT;
  DELETE FROM public.qwerty_sync_accounts WHERE owner_id = p_owner_id;
  RETURN jsonb_build_object('ok', true, 'chunksDeleted', v_chunks, 'reviewsDeleted', v_reviews);
END;
$$;

REVOKE ALL ON FUNCTION public.qwerty_sql_commit(text,text,text,bigint,text,jsonb,jsonb,jsonb,jsonb,integer,jsonb,jsonb,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.qwerty_sql_delete_account(text) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.qwerty_sql_commit(text,text,text,bigint,text,jsonb,jsonb,jsonb,jsonb,integer,jsonb,jsonb,boolean) TO service_role;
    GRANT EXECUTE ON FUNCTION public.qwerty_sql_delete_account(text) TO service_role;
  END IF;
END;
$$;

-- Prompt PostgREST to refresh its exposed schema cache immediately
NOTIFY pgrst, 'reload schema';
