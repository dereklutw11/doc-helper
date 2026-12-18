-- 1. Add deputy (代理人) columns to work_tasks
ALTER TABLE work_tasks ADD COLUMN deputy_email TEXT NOT NULL DEFAULT '';
ALTER TABLE work_tasks ADD COLUMN deputy_name TEXT NOT NULL DEFAULT '';

-- 2. Create supervisor-managed work_subsystems table (PE / PM / Manager only)
CREATE TABLE IF NOT EXISTS work_subsystems (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  specialty TEXT NOT NULL,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL,
  UNIQUE(specialty, name)
);

CREATE INDEX IF NOT EXISTS idx_work_subsystems_specialty ON work_subsystems (specialty, name);

-- 3. Seed preset subsystems (機電 9 項、交控 12 項、行政 2 項；防災／交管留空待主管新增)
INSERT OR IGNORE INTO work_subsystems (specialty, name, created_by, created_at) VALUES
  ('機電', '倉儲系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('機電', '監控系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('機電', '空調系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('機電', '消防系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('機電', '電力系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('機電', '照明系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('機電', '給排水系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('機電', '通風系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('機電', '巡檢系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('交控', '地磅系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('交控', '網路系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('交控', '交管系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('交控', '圖控系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('交控', '門禁系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('交控', '資蒐系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('交控', '資顯系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('交控', '資安管理', 'system', '2026-12-18T00:00:00.000Z'),
  ('交控', '中央電腦系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('交控', '無線電話系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('交控', '有線電話系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('交控', '廣播系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('行政', '考勤系統', 'system', '2026-12-18T00:00:00.000Z'),
  ('行政', '車輛管理', 'system', '2026-12-18T00:00:00.000Z');
