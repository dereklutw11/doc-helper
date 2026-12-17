-- 新增自訂認列進度欄位（NULL 代表自動採用 BR208 認列上限；有填值時仍受 BR208 上限管控）
ALTER TABLE managed_projects ADD COLUMN custom_recognized_progress REAL DEFAULT NULL;
