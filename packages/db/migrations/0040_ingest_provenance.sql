CREATE TABLE ingest_provenance_minute (
  bucket timestamptz NOT NULL,
  route text NOT NULL CHECK (route IN ('ingest_browser', 'ingest_server', 'ingest_server_batch', 'releases')),
  ingress text NOT NULL CHECK (ingress IN ('man', 'vps', 'loopback', 'unknown')),
  producer text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('accepted', 'duplicate', 'rejected_4xx', 'failed_5xx')),
  count bigint NOT NULL,
  PRIMARY KEY (bucket, route, ingress, producer, outcome)
);

CREATE TABLE ingest_request_minute (
  bucket timestamptz NOT NULL,
  route text NOT NULL CHECK (route IN ('ingest_browser', 'ingest_server', 'ingest_server_batch', 'releases')),
  ingress text NOT NULL CHECK (ingress IN ('man', 'vps', 'loopback', 'unknown')),
  http_status_class text NOT NULL CHECK (http_status_class IN ('2xx', '4xx', '5xx')),
  count bigint NOT NULL,
  PRIMARY KEY (bucket, route, ingress, http_status_class)
);
