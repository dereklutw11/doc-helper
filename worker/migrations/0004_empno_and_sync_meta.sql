-- 新增員工編號欄位與同步時間戳記設定
ALTER TABLE user_permissions ADD COLUMN emp_no TEXT NOT NULL DEFAULT '';

INSERT OR IGNORE INTO unit_settings (key, value) VALUES
  ('directory_last_synced_at', ''),
  ('projects_last_synced_at', '');
