-- Phase 2：控管計畫履約成本儀表板與人員權限／組別管理資料表 (Cloudflare D1)

CREATE TABLE IF NOT EXISTS user_permissions (
  email TEXT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  is_in_unit INTEGER NOT NULL DEFAULT 1,         -- 1 = 營運管理組同仁，0 = 其他組別同仁
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'pm', 'user')),
  assigned_projects TEXT NOT NULL DEFAULT '[]',  -- JSON 陣列，例：["14124"]
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE IF NOT EXISTS unit_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE IF NOT EXISTS managed_projects (
  proj_no TEXT PRIMARY KEY,
  proj_name TEXT NOT NULL DEFAULT '',
  client_name TEXT NOT NULL DEFAULT '',
  pm_name TEXT NOT NULL DEFAULT '',
  pm_email TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  data_ym TEXT NOT NULL DEFAULT '',
  headcount REAL NOT NULL DEFAULT 0,
  dept_service_fee REAL NOT NULL DEFAULT 0,
  budget_amount REAL NOT NULL DEFAULT 0,
  actual_progress REAL NOT NULL DEFAULT 0,       -- 小數格式，如 0.3123 代表 31.23%
  planned_progress REAL NOT NULL DEFAULT 0,
  prev_year_cum_recognized REAL NOT NULL DEFAULT 0,
  cum_actual_cost REAL NOT NULL DEFAULT 0,
  prev_year_cum_cost REAL NOT NULL DEFAULT 0,
  outsourcing_payable REAL NOT NULL DEFAULT 0,
  cum_billed_amount REAL NOT NULL DEFAULT 0,
  cum_collected_amount REAL NOT NULL DEFAULT 0,
  cost_salary REAL NOT NULL DEFAULT 0,
  cost_support REAL NOT NULL DEFAULT 0,
  cost_indirect REAL NOT NULL DEFAULT 0,
  outsourcing_est_settlement REAL NOT NULL DEFAULT 0,
  outsourcing_paid REAL NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- 預設組別與 BR208 參數（盈餘認列上限預設 35%）
INSERT OR IGNORE INTO unit_settings (key, value) VALUES
  ('unit_name', '營運管理組'),
  ('unit_headcount_limit', '52'),
  ('br208_profit_cap_rate', '0.35'),
  ('br208_base_profit_rate', '0.20');

-- 初始 6 個控管計畫骨架（不含任何財務數字，實際數字由本機書籤或介面同步至雲端 D1）
INSERT OR IGNORE INTO managed_projects (proj_no, proj_name, status) VALUES
  ('13120', '113年「台9線南迴公路安朔交控中心暨交控及機電系統」委託民間營運管理服務', 'active'),
  ('14124', '蘇花路廊交控中心暨交控機電系統委託民間營運管理服務', 'active'),
  ('15091', '「高雄港過港隧道機電、消防及監控系統管理整合規劃」委託技術服務', 'active'),
  ('15138', '蘇澳鎮市區省道台9線周邊路網幹道交通工程改善委託服務工作', 'active'),
  ('16937', 'AI智慧交控監測與異常告警整合系統開發計畫', 'active'),
  ('16938', '蘇花改隧道機電交控系統AI智慧化調控與淨零碳排研發', 'active');
