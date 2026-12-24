-- 批次 2：「考核」分頁 Phase 1（平時實績累積、季度排序考評、組務會議四欄拆解、獎項加分、職務基準線）

-- 1. 各計畫每季考評主檔（控制開放/截止視窗、自動鎖定、副理手動重新開放與送出簽核紀錄）
CREATE TABLE IF NOT EXISTS appraisal_quarterly_cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  year INTEGER NOT NULL,
  quarter INTEGER NOT NULL CHECK (quarter BETWEEN 1 AND 4),
  project_no TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted')),
  manual_open_override INTEGER NOT NULL DEFAULT 0,
  manual_open_until TEXT NOT NULL DEFAULT '',
  custom_open_date TEXT NOT NULL DEFAULT '',
  custom_close_date TEXT NOT NULL DEFAULT '',
  evaluator_email TEXT NOT NULL DEFAULT '',
  evaluator_name TEXT NOT NULL DEFAULT '',
  is_deputy INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT NOT NULL DEFAULT '',
  last_opened_notified_date TEXT NOT NULL DEFAULT '',
  last_reminded_date TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE(year, quarter, project_no)
);

-- 2. 每位同仁每季排序、免評狀態、評語與 AI 工作雙欄彙整
CREATE TABLE IF NOT EXISTS appraisal_quarterly_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  year INTEGER NOT NULL,
  quarter INTEGER NOT NULL CHECK (quarter BETWEEN 1 AND 4),
  project_no TEXT NOT NULL,
  employee_email TEXT NOT NULL,
  employee_name TEXT NOT NULL DEFAULT '',
  emp_no TEXT NOT NULL DEFAULT '',
  rank_order INTEGER NOT NULL DEFAULT 0,
  is_exempt INTEGER NOT NULL DEFAULT 0,
  exempt_reason TEXT NOT NULL DEFAULT '',
  active_months REAL NOT NULL DEFAULT 3,
  comment_performance TEXT NOT NULL DEFAULT '',
  comment_improvement TEXT NOT NULL DEFAULT '',
  ai_work_description TEXT NOT NULL DEFAULT '',
  ai_work_execution TEXT NOT NULL DEFAULT '',
  ai_work_metrics_json TEXT NOT NULL DEFAULT '{}',
  ai_summarized_at TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE(year, quarter, project_no, employee_email)
);

CREATE INDEX IF NOT EXISTS idx_appraisal_entries_emp
  ON appraisal_quarterly_entries (employee_email, year, quarter);

-- 3. 每月組務會議與客觀實績庫（固定四欄 + 標準化事實槽 + 預留外部系統介接）
CREATE TABLE IF NOT EXISTS appraisal_monthly_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  year_month TEXT NOT NULL,
  project_no TEXT NOT NULL DEFAULT '',
  employee_email TEXT NOT NULL,
  employee_name TEXT NOT NULL DEFAULT '',
  main_duties TEXT NOT NULL DEFAULT '',
  prev_month_work TEXT NOT NULL DEFAULT '',
  curr_month_work TEXT NOT NULL DEFAULT '',
  supervisor_assignments_status TEXT NOT NULL DEFAULT '',
  routine_delivery TEXT NOT NULL DEFAULT '例行業務穩定達成',
  highlights TEXT NOT NULL DEFAULT '',
  issues_to_improve TEXT NOT NULL DEFAULT '',
  cross_team_collab TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT 'pdf_upload' CHECK (source_type IN ('pdf_upload', 'manual_supervisor', 'system_sync')),
  source_file_name TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE(year_month, employee_email, source_type)
);

CREATE INDEX IF NOT EXISTS idx_appraisal_evidence_ym
  ON appraisal_monthly_evidence (year_month, project_no);

-- 4. 平時獲獎與重大榮譽加分紀錄（計畫經理可提報、副理核定生效）
CREATE TABLE IF NOT EXISTS appraisal_awards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  year INTEGER NOT NULL,
  employee_email TEXT NOT NULL,
  employee_name TEXT NOT NULL DEFAULT '',
  project_no TEXT NOT NULL DEFAULT '',
  award_title TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'company',
  role_type TEXT NOT NULL DEFAULT 'lead' CHECK (role_type IN ('lead', 'support')),
  base_points REAL NOT NULL DEFAULT 3,
  effective_points REAL NOT NULL DEFAULT 3,
  award_date TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  submitted_by TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_appraisal_awards_year_emp
  ON appraisal_awards (year, employee_email);

-- 5. 職務基準線與任務難度檔案（供 Phase 1 顯示與 Phase 2 反偏見年度考核共用）
CREATE TABLE IF NOT EXISTS appraisal_job_baselines (
  employee_email TEXT PRIMARY KEY,
  job_grade TEXT NOT NULL DEFAULT '',
  role_duties TEXT NOT NULL DEFAULT '',
  difficulty_level TEXT NOT NULL DEFAULT 'standard',
  expected_standard TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- 6. 預設考核參數
INSERT OR IGNORE INTO unit_settings (key, value, updated_at) VALUES
  ('appraisal_target_projects', '["14124","13120"]', '2026-12-24T00:00:00.000Z'),
  ('appraisal_remind_days_before', '3', '2026-12-24T00:00:00.000Z'),
  ('appraisal_pm_deputies', '{}', '2026-12-24T00:00:00.000Z'),
  ('appraisal_ai_model', 'gemini-helium', '2026-12-24T00:00:00.000Z'),
  ('appraisal_scoring_rubric', '做到該職級本分為基準（中段）；須有具體流程優化、關鍵介面整合、重大危機處理或跨組支援成果方可列為前段；嚴禁僅因字數多或形容詞修飾給予加分。', '2026-12-24T00:00:00.000Z'),
  ('appraisal_calibration_weights', '{"14124":{"complexity":4,"hardship":0},"13120":{"complexity":0,"hardship":1},"awardCap":12}', '2026-12-24T00:00:00.000Z');
