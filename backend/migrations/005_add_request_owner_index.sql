CREATE INDEX IF NOT EXISTS idx_requests_created_by_created_at
  ON requests (created_by, created_at DESC, id ASC);
