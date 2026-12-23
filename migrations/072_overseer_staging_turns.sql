BEGIN;

ALTER TABLE overseer_control_events
  DROP CONSTRAINT overseer_control_events_resource_kind_check,
  ADD CONSTRAINT overseer_control_events_resource_kind_check
    CHECK (resource_kind IN ('PARENT','CHILD','REPOSITORY_LEASE','VERIFIER_REGISTRY','FUSION_BUDGET','STAGING_TURN'));

CREATE TABLE overseer_staging_requests (
  id TEXT PRIMARY KEY,
  sequence BIGINT NOT NULL UNIQUE CHECK (sequence > 0),
  principal TEXT NOT NULL,
  product_issue INTEGER NOT NULL CHECK (product_issue IN (6277,6803,1501,6436)),
  idempotency_key TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (jsonb_typeof(payload::jsonb) = 'object'),
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','granted','released','expired')),
  executor TEXT,
  operation_id TEXT,
  UNIQUE (principal, idempotency_key),
  UNIQUE (executor, operation_id),
  CHECK ((executor IS NULL) = (operation_id IS NULL))
);

CREATE INDEX overseer_staging_requests_active
  ON overseer_staging_requests (sequence) WHERE state IN ('queued','granted');

CREATE TABLE overseer_staging_turns (
  service_key TEXT PRIMARY KEY CHECK (service_key IN ('shopops-api-staging','lspro-ce-staging','lspro-staging')),
  request_id TEXT NOT NULL REFERENCES overseer_staging_requests(id)
);

COMMIT;
