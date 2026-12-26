-- Qwerty Plus PostgreSQL v1 -> v2 In-Place Upgrade (idempotent, < 10,000 chars)
ALTER TABLE public.qwerty_sync_chunks ADD COLUMN IF NOT EXISTS payload_bin bytea;
ALTER TABLE public.qwerty_sync_chunks ALTER COLUMN payload_gz SET DEFAULT '';
ALTER TABLE public.qwerty_sync_stage_chunks ADD COLUMN IF NOT EXISTS payload_bin bytea;
ALTER TABLE public.qwerty_sync_stage_chunks ALTER COLUMN payload_gz SET DEFAULT '';

UPDATE public.qwerty_sync_chunks SET payload_bin = decode(payload_gz, 'base64'), payload_gz = ''
WHERE payload_bin IS NULL AND payload_gz IS NOT NULL AND length(payload_gz) > 0;

CREATE OR REPLACE FUNCTION public.qwerty_sql_commit(
  p_owner_id text, p_request_id text, p_body_sha256 text, p_base_revision bigint,
  p_logical_fingerprint text, p_navigation jsonb, p_settings jsonb, p_learn_runtime jsonb,
  p_database_meta jsonb, p_word_record_count integer,
  p_inline_chunks jsonb DEFAULT '[]'::jsonb, p_review_states jsonb DEFAULT '[]'::jsonb,
  p_replace_all boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cur_rev bigint; v_cur_seq bigint; v_new_rev bigint; v_new_seq bigint;
  v_receipt record; v_sc integer := 0; v_sr integer := 0;
BEGIN
  IF p_owner_id IS NULL OR length(trim(p_owner_id)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_owner');
  END IF;
  INSERT INTO qwerty_sync_accounts (owner_id) VALUES (p_owner_id) ON CONFLICT (owner_id) DO NOTHING;
  SELECT revision, next_seq INTO v_cur_rev, v_cur_seq FROM qwerty_sync_accounts WHERE owner_id = p_owner_id FOR UPDATE;
  SELECT body_sha256, revision, seq INTO v_receipt FROM qwerty_sync_receipts WHERE owner_id = p_owner_id AND request_id = p_request_id;
  IF FOUND THEN
    IF v_receipt.body_sha256 = p_body_sha256 THEN
      RETURN jsonb_build_object('ok', true, 'status', 'replayed', 'revision', v_receipt.revision, 'seq', v_receipt.seq);
    END IF;
    RETURN jsonb_build_object('ok', false, 'error', 'request_id_conflict', 'currentRevision', v_cur_rev, 'currentSeq', v_cur_seq);
  END IF;
  IF v_cur_rev <> p_base_revision THEN
    RETURN jsonb_build_object('ok', false, 'error', 'stale_revision', 'currentRevision', v_cur_rev, 'currentSeq', v_cur_seq);
  END IF;
  v_new_rev := v_cur_rev + 1; v_new_seq := v_cur_seq + 1;
  IF p_replace_all THEN
    DELETE FROM qwerty_sync_chunks WHERE owner_id = p_owner_id;
    DELETE FROM qwerty_review_word_states WHERE owner_id = p_owner_id;
  END IF;

  INSERT INTO qwerty_sync_chunks (owner_id, table_name, chunk_id, seq, record_count, payload_gz, payload_bin, payload_sha256, updated_at)
  SELECT owner_id, table_name, chunk_id, v_new_seq, record_count, '', COALESCE(payload_bin, decode(payload_gz, 'base64')), payload_sha256, now()
  FROM qwerty_sync_stage_chunks WHERE owner_id = p_owner_id AND request_id = p_request_id
  ON CONFLICT (owner_id, table_name, chunk_id) DO UPDATE SET
    seq = EXCLUDED.seq, record_count = EXCLUDED.record_count, payload_gz = '', payload_bin = EXCLUDED.payload_bin, payload_sha256 = EXCLUDED.payload_sha256, updated_at = now();
  GET DIAGNOSTICS v_sc = ROW_COUNT;

  INSERT INTO qwerty_review_word_states (owner_id, dict, word, seq, next_review_at, last_reviewed_at, review_count, payload, updated_at)
  SELECT owner_id, dict, word, v_new_seq, next_review_at, last_reviewed_at, review_count, payload, now()
  FROM qwerty_sync_stage_reviews WHERE owner_id = p_owner_id AND request_id = p_request_id
  ON CONFLICT (owner_id, dict, word) DO UPDATE SET
    seq = EXCLUDED.seq, next_review_at = EXCLUDED.next_review_at, last_reviewed_at = EXCLUDED.last_reviewed_at, review_count = EXCLUDED.review_count, payload = EXCLUDED.payload, updated_at = now();
  GET DIAGNOSTICS v_sr = ROW_COUNT;

  IF p_inline_chunks IS NOT NULL AND jsonb_typeof(p_inline_chunks) = 'array' AND jsonb_array_length(p_inline_chunks) > 0 THEN
    INSERT INTO qwerty_sync_chunks (owner_id, table_name, chunk_id, seq, record_count, payload_gz, payload_bin, payload_sha256, updated_at)
    SELECT p_owner_id, x.table_name, x.chunk_id, v_new_seq, COALESCE(x.record_count, 0), '', decode(x.payload_gz, 'base64'), x.payload_sha256, now()
    FROM jsonb_to_recordset(p_inline_chunks) AS x(table_name text, chunk_id text, record_count integer, payload_gz text, payload_sha256 text)
    ON CONFLICT (owner_id, table_name, chunk_id) DO UPDATE SET
      seq = EXCLUDED.seq, record_count = EXCLUDED.record_count, payload_gz = '', payload_bin = EXCLUDED.payload_bin, payload_sha256 = EXCLUDED.payload_sha256, updated_at = now();
  END IF;

  IF p_review_states IS NOT NULL AND jsonb_typeof(p_review_states) = 'array' AND jsonb_array_length(p_review_states) > 0 THEN
    INSERT INTO qwerty_review_word_states (owner_id, dict, word, seq, next_review_at, last_reviewed_at, review_count, payload, updated_at)
    SELECT p_owner_id, x.dict, x.word, v_new_seq, COALESCE(x.next_review_at, 0), COALESCE(x.last_reviewed_at, 0), COALESCE(x.review_count, 0), x.payload, now()
    FROM jsonb_to_recordset(p_review_states) AS x(dict text, word text, next_review_at bigint, last_reviewed_at bigint, review_count integer, payload jsonb)
    ON CONFLICT (owner_id, dict, word) DO UPDATE SET
      seq = EXCLUDED.seq, next_review_at = EXCLUDED.next_review_at, last_reviewed_at = EXCLUDED.last_reviewed_at, review_count = EXCLUDED.review_count, payload = EXCLUDED.payload, updated_at = now();
  END IF;

  UPDATE qwerty_sync_accounts
  SET revision = v_new_rev, next_seq = v_new_seq, logical_fingerprint = p_logical_fingerprint,
      navigation = COALESCE(p_navigation, navigation), settings = COALESCE(p_settings, settings),
      learn_runtime = COALESCE(p_learn_runtime, learn_runtime), database_meta = COALESCE(p_database_meta, database_meta),
      word_record_count = COALESCE(p_word_record_count, word_record_count), updated_at = now()
  WHERE owner_id = p_owner_id;

  INSERT INTO qwerty_sync_receipts (owner_id, request_id, body_sha256, revision, seq) VALUES (p_owner_id, p_request_id, p_body_sha256, v_new_rev, v_new_seq);
  DELETE FROM qwerty_sync_stage_chunks WHERE owner_id = p_owner_id AND request_id = p_request_id;
  DELETE FROM qwerty_sync_stage_reviews WHERE owner_id = p_owner_id AND request_id = p_request_id;
  DELETE FROM qwerty_sync_receipts WHERE owner_id = p_owner_id AND request_id NOT IN (
    SELECT request_id FROM qwerty_sync_receipts WHERE owner_id = p_owner_id ORDER BY revision DESC LIMIT 64
  );
  RETURN jsonb_build_object('ok', true, 'status', 'committed', 'revision', v_new_rev, 'seq', v_new_seq, 'stagedChunks', v_sc, 'stagedReviews', v_sr);
END;
$$;

CREATE OR REPLACE FUNCTION public.qwerty_sql_pull(
  p_owner_id text, p_since_seq bigint DEFAULT 0, p_chunk_offset integer DEFAULT 0,
  p_review_offset integer DEFAULT 0, p_chunk_limit integer DEFAULT 30, p_review_limit integer DEFAULT 400
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_h record; v_c jsonb; v_r jsonb; v_cc integer; v_rc integer;
BEGIN
  SELECT owner_id, revision, next_seq, logical_fingerprint, navigation, settings, learn_runtime, database_meta, word_record_count, updated_at
  INTO v_h FROM qwerty_sync_accounts WHERE owner_id = p_owner_id;
  IF NOT FOUND OR v_h.revision <= 0 THEN
    RETURN jsonb_build_object('hasData', false, 'revision', 0, 'seq', 0, 'chunks', '[]'::jsonb, 'reviewStates', '[]'::jsonb, 'hasMoreChunks', false, 'nextChunkOffset', 0, 'hasMoreReviews', false, 'nextReviewOffset', 0);
  END IF;

  WITH rows AS (
    SELECT table_name, chunk_id, seq, record_count, replace(encode(COALESCE(payload_bin, decode(payload_gz, 'base64')), 'base64'), E'\n', '') AS pgz, payload_sha256
    FROM qwerty_sync_chunks WHERE owner_id = p_owner_id AND seq > p_since_seq
    ORDER BY seq ASC, table_name ASC, chunk_id ASC OFFSET p_chunk_offset LIMIT (p_chunk_limit + 1)
  ), lim AS (SELECT * FROM rows LIMIT p_chunk_limit)
  SELECT COALESCE(jsonb_agg(jsonb_build_object('tableName', table_name, 'chunkId', chunk_id, 'seq', seq, 'recordCount', record_count, 'payloadGz', pgz, 'payloadSha256', payload_sha256)), '[]'::jsonb),
         (SELECT count(*)::integer FROM rows) INTO v_c, v_cc FROM lim;

  WITH rows AS (
    SELECT dict, word, seq, next_review_at, last_reviewed_at, review_count, payload
    FROM qwerty_review_word_states WHERE owner_id = p_owner_id AND seq > p_since_seq
    ORDER BY seq ASC, dict ASC, word ASC OFFSET p_review_offset LIMIT (p_review_limit + 1)
  ), lim AS (SELECT * FROM rows LIMIT p_review_limit)
  SELECT COALESCE(jsonb_agg(jsonb_build_object('dict', dict, 'word', word, 'seq', seq, 'nextReviewAt', next_review_at, 'lastReviewedAt', last_reviewed_at, 'reviewCount', review_count, 'payload', payload)), '[]'::jsonb),
         (SELECT count(*)::integer FROM rows) INTO v_r, v_rc FROM lim;

  RETURN jsonb_build_object(
    'hasData', true, 'revision', v_h.revision, 'seq', v_h.next_seq, 'logicalFingerprint', v_h.logical_fingerprint,
    'navigation', v_h.navigation, 'settings', v_h.settings, 'learnRuntime', v_h.learn_runtime,
    'databaseMeta', v_h.database_meta, 'wordRecordCount', v_h.word_record_count, 'updatedAt', v_h.updated_at,
    'chunks', v_c, 'reviewStates', v_r, 'hasMoreChunks', v_cc > p_chunk_limit,
    'nextChunkOffset', p_chunk_offset + LEAST(v_cc, p_chunk_limit),
    'hasMoreReviews', v_rc > p_review_limit,
    'nextReviewOffset', p_review_offset + LEAST(v_rc, p_review_limit)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.qwerty_sql_pull(text,bigint,integer,integer,integer,integer) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.qwerty_sql_pull(text,bigint,integer,integer,integer,integer) TO service_role;
  END IF;
END; $$;
NOTIFY pgrst, 'reload schema';
