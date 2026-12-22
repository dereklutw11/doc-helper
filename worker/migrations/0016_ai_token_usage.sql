CREATE TABLE IF NOT EXISTS ai_token_usage_daily (
  email TEXT NOT NULL,
  usage_date TEXT NOT NULL,
  key_tier TEXT NOT NULL DEFAULT 'free',
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  request_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (email, usage_date, key_tier)
);

CREATE INDEX IF NOT EXISTS idx_ai_token_usage_date
  ON ai_token_usage_daily (usage_date);
