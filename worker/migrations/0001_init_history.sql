-- 公文小老師 AI 檢核系統：跨同仁共享歷史紀錄與分類資料表 (Cloudflare D1)
CREATE TABLE IF NOT EXISTS audit_history (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('anomaly', 'letter', 'memo', 'minutes')),
  categories TEXT NOT NULL DEFAULT '[]',          -- JSON 陣列，例：["錯別字","大陸用語","國安告警"]
  title TEXT NOT NULL,                            -- 問題／文件簡短標題
  input_summary TEXT NOT NULL DEFAULT '',         -- 輸入文字摘要（最多 300 字）
  score INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT '',
  model_used TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL,                      -- AI 完整結構化檢核結果 JSON
  author_email TEXT NOT NULL DEFAULT 'anonymous', -- 預留 Google 登入後記錄提問同仁 Email
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_history_mode_created
  ON audit_history (mode, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_history_created
  ON audit_history (created_at DESC);
