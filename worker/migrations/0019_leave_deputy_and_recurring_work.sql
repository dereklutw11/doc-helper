-- 批次 1：留職停薪狀態與歷史區間表、全員預設代理人、每月例行性重複工作排程

-- 1. user_permissions 擴充留職停薪旗標與全員預設代理人
ALTER TABLE user_permissions ADD COLUMN is_on_leave INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_permissions ADD COLUMN default_deputy_email TEXT NOT NULL DEFAULT '';

-- 2. 留職停薪起迄區間歷史表（供日後跨年度「考核」分頁準確計算實際在職月數）
CREATE TABLE IF NOT EXISTS user_leave_periods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  start_date TEXT NOT NULL DEFAULT '',
  end_date TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_user_leave_periods_email
  ON user_leave_periods (email, start_date DESC);

-- 3. 工作分頁「每月例行性重複工作」排程規則表
CREATE TABLE IF NOT EXISTS work_recurring_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_group TEXT NOT NULL,
  specialty TEXT NOT NULL,
  subsystem TEXT NOT NULL DEFAULT '',
  title_template TEXT NOT NULL,
  assignee_email TEXT NOT NULL DEFAULT '',
  assignee_name TEXT NOT NULL DEFAULT '',
  deputy_email TEXT NOT NULL DEFAULT '',
  deputy_name TEXT NOT NULL DEFAULT '',
  approval_level TEXT NOT NULL DEFAULT 'pe',
  progress_note TEXT NOT NULL DEFAULT '',
  due_day INTEGER NOT NULL DEFAULT 25,
  lead_days INTEGER NOT NULL DEFAULT 7,
  end_date TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
  last_generated_period TEXT NOT NULL DEFAULT '',
  created_by_email TEXT NOT NULL DEFAULT '',
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 4. work_tasks 關聯例行規則與期別（唯一索引防重複開單）
ALTER TABLE work_tasks ADD COLUMN recurring_rule_id INTEGER DEFAULT NULL;
ALTER TABLE work_tasks ADD COLUMN recurring_period TEXT NOT NULL DEFAULT '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_work_tasks_recurring_unique
  ON work_tasks (recurring_rule_id, recurring_period)
  WHERE recurring_rule_id IS NOT NULL AND recurring_period != '';
