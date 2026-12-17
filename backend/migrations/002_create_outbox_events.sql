CREATE TABLE outbox_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  request_id UUID NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  published_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  locked_until TIMESTAMPTZ,
  last_error TEXT,
  CONSTRAINT outbox_events_type_check CHECK (
    event_type IN ('REQUEST_CREATED', 'REQUEST_APPROVED', 'REQUEST_REJECTED')
  ),
  CONSTRAINT outbox_events_attempts_check CHECK (attempts >= 0)
);

CREATE INDEX outbox_events_pending_idx
  ON outbox_events (next_attempt_at, created_at)
  WHERE published_at IS NULL;
