-- P3-05: token bucket dùng chung giữa nhiều instance API (RATE_LIMIT_STORE=postgres).
-- UNLOGGED: mất khi crash cũng không sao (bucket mất = coi như đầy).
CREATE UNLOGGED TABLE rate_limit_buckets (
  key varchar(200) PRIMARY KEY,
  tokens double precision NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX rate_limit_buckets_updated_idx ON rate_limit_buckets (updated_at);

-- Lấy 1 token (nguyên tử nhờ khóa hàng). Bucket chưa có = đầy. Thời gian theo clock_timestamp() của DB
-- (mọi instance dùng chung một đồng hồ). Bị từ chối thì không trừ token.
CREATE FUNCTION rate_limit_take(p_key text, p_capacity double precision, p_per_second double precision,
                                OUT allowed boolean, OUT tokens double precision)
LANGUAGE plpgsql AS $$
DECLARE
  v_tokens double precision;
  v_at timestamptz;
  v_now timestamptz;
BEGIN
  LOOP
    SELECT b.tokens, b.updated_at INTO v_tokens, v_at FROM rate_limit_buckets b WHERE b.key = p_key FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO rate_limit_buckets (key, tokens, updated_at) VALUES (p_key, p_capacity - 1, clock_timestamp())
      ON CONFLICT (key) DO NOTHING;
      IF FOUND THEN
        allowed := true;
        tokens := p_capacity - 1;
        RETURN;
      END IF;
      CONTINUE; -- instance khác vừa chèn: đọc lại dưới khóa
    END IF;
    v_now := greatest(clock_timestamp(), v_at);
    v_tokens := least(p_capacity, v_tokens + extract(epoch FROM v_now - v_at) * p_per_second);
    allowed := v_tokens >= 1;
    IF allowed THEN
      v_tokens := v_tokens - 1;
    END IF;
    UPDATE rate_limit_buckets b SET tokens = v_tokens, updated_at = v_now WHERE b.key = p_key;
    tokens := v_tokens;
    RETURN;
  END LOOP;
END
$$;
