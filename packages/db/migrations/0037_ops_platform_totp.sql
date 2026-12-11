CREATE TABLE IF NOT EXISTS ops_platform_totp_factors (
  factor_id UUID PRIMARY KEY,
  auth_uid TEXT NOT NULL CHECK (length(auth_uid) BETWEEN 1 AND 256),
  generation INTEGER NOT NULL CHECK (generation > 0),
  state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'revoked')),
  encrypted_secret TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ,
  activated_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT ops_platform_totp_factors_auth_generation UNIQUE (auth_uid, generation),
  CONSTRAINT ops_platform_totp_factors_id_generation UNIQUE (factor_id, generation),
  CONSTRAINT ops_platform_totp_factors_id_generation_auth_uid UNIQUE (factor_id, generation, auth_uid),
  CONSTRAINT ops_platform_totp_factors_state_dates CHECK (
    (state = 'pending' AND expires_at IS NOT NULL AND activated_at IS NULL AND revoked_at IS NULL)
    OR (state = 'active' AND activated_at IS NOT NULL AND revoked_at IS NULL)
    OR (state = 'revoked' AND revoked_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ops_platform_totp_one_pending_per_uid
  ON ops_platform_totp_factors (auth_uid) WHERE state = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS ops_platform_totp_one_active_per_uid
  ON ops_platform_totp_factors (auth_uid) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS ops_platform_totp_expired_pending
  ON ops_platform_totp_factors (expires_at) WHERE state = 'pending';

CREATE TABLE IF NOT EXISTS ops_totp_timestep_use (
  factor_id UUID NOT NULL,
  factor_generation INTEGER NOT NULL CHECK (factor_generation > 0),
  time_step BIGINT NOT NULL CHECK (time_step >= 0),
  used_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (factor_id, factor_generation, time_step),
  CONSTRAINT ops_totp_timestep_factor_generation_fk
    FOREIGN KEY (factor_id, factor_generation)
    REFERENCES ops_platform_totp_factors (factor_id, generation)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ops_platform_totp_rotate_requests (
  request_id UUID PRIMARY KEY,
  auth_uid TEXT NOT NULL CHECK (length(auth_uid) BETWEEN 1 AND 256),
  factor_id UUID NOT NULL,
  factor_generation INTEGER NOT NULL CHECK (factor_generation > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'consumed', 'expired')),
  requested_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CONSTRAINT ops_platform_totp_rotate_factor_fk
    FOREIGN KEY (factor_id, factor_generation, auth_uid)
    REFERENCES ops_platform_totp_factors (factor_id, generation, auth_uid)
    ON DELETE CASCADE,
  CONSTRAINT ops_platform_totp_rotate_dates CHECK (
    expires_at > requested_at AND
    ((status IN ('pending', 'expired') AND consumed_at IS NULL) OR
     (status = 'consumed' AND consumed_at >= requested_at AND consumed_at < expires_at))
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ops_platform_totp_one_pending_rotate_per_uid
  ON ops_platform_totp_rotate_requests (auth_uid) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS ops_platform_totp_rotate_expiry
  ON ops_platform_totp_rotate_requests (expires_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS ops_platform_totp_rotate_expired
  ON ops_platform_totp_rotate_requests (expires_at) WHERE status = 'expired';

CREATE INDEX IF NOT EXISTS ops_platform_totp_uid_generation
  ON ops_platform_totp_factors (auth_uid, generation DESC);
