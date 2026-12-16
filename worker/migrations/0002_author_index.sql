-- 依使用者帳號（author_email）快速檢索個人雲端歷史紀錄索引
CREATE INDEX IF NOT EXISTS idx_audit_history_author_created
  ON audit_history (author_email, created_at DESC);
