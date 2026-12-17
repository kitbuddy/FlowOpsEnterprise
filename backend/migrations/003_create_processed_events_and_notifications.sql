CREATE TABLE processed_events (
  event_id UUID PRIMARY KEY,
  event_type TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT processed_events_type_check CHECK (
    event_type IN ('REQUEST_CREATED', 'REQUEST_APPROVED', 'REQUEST_REJECTED')
  )
);

CREATE TABLE notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL UNIQUE REFERENCES processed_events(event_id),
  request_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT notifications_type_check CHECK (
    event_type IN ('REQUEST_CREATED', 'REQUEST_APPROVED', 'REQUEST_REJECTED')
  )
);

CREATE INDEX notifications_request_created_idx
  ON notifications (request_id, created_at DESC);
