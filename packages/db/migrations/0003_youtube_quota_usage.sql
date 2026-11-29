CREATE TABLE youtube_quota_usage (
  usage_date date NOT NULL,
  api_key_suffix text NOT NULL,
  units_used integer NOT NULL DEFAULT 0,
  calls_count integer NOT NULL DEFAULT 0,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (usage_date, api_key_suffix)
);

CREATE INDEX youtube_quota_usage_date_idx ON youtube_quota_usage (usage_date);

ALTER TABLE youtube_quota_usage ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE youtube_quota_usage IS
  'Estimated YouTube Data API v3 unit consumption per (UTC date, last-6-chars of API key). Updated by the worker via INSERT...ON CONFLICT after every API call.';
