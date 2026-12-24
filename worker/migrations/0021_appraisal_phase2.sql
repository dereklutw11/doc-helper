-- 批次 3：「考核」分頁 Phase 2（副理專用全組共用考績總排序、橫向校準報告、反偏見年度 4 欄評語、同仁自評介接）

-- 1. 年度共用考績校正總表與 4 欄評語（嚴格僅副理／管理員存取）
CREATE TABLE IF NOT EXISTS appraisal_annual_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  year INTEGER NOT NULL,
  employee_email TEXT NOT NULL,
  employee_name TEXT NOT NULL DEFAULT '',
  emp_no TEXT NOT NULL DEFAULT '',
  primary_project TEXT NOT NULL DEFAULT '',
  org_level TEXT NOT NULL DEFAULT 'engineer',
  active_months_year REAL NOT NULL DEFAULT 12,
  q1_rank INTEGER,
  q1_total INTEGER,
  q2_rank INTEGER,
  q2_total INTEGER,
  q3_rank INTEGER,
  q3_total INTEGER,
  q4_rank INTEGER,
  q4_total INTEGER,
  base_pr_score REAL NOT NULL DEFAULT 0,
  complexity_adj REAL NOT NULL DEFAULT 0,
  hardship_adj REAL NOT NULL DEFAULT 0,
  award_bonus REAL NOT NULL DEFAULT 0,
  calibrated_score REAL NOT NULL DEFAULT 0,
  final_rank INTEGER NOT NULL DEFAULT 0,
  is_final_rank_manual INTEGER NOT NULL DEFAULT 0,
  self_review_text TEXT NOT NULL DEFAULT '',
  self_review_source TEXT NOT NULL DEFAULT '',
  major_contributions TEXT NOT NULL DEFAULT '',
  improvement_areas TEXT NOT NULL DEFAULT '',
  personal_strengths TEXT NOT NULL DEFAULT '',
  development_behaviors TEXT NOT NULL DEFAULT '',
  ai_evidence_citations_json TEXT NOT NULL DEFAULT '[]',
  is_manual_edited INTEGER NOT NULL DEFAULT 0,
  ai_generated_at TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE(year, employee_email)
);

CREATE INDEX IF NOT EXISTS idx_appraisal_annual_year
  ON appraisal_annual_reviews (year, final_rank);

-- 2. 年度橫向校準報告與邊界案例對照表
CREATE TABLE IF NOT EXISTS appraisal_annual_calibration_reports (
  year INTEGER PRIMARY KEY,
  weights_json TEXT NOT NULL DEFAULT '{}',
  horizontal_comparison_md TEXT NOT NULL DEFAULT '',
  boundary_cases_json TEXT NOT NULL DEFAULT '[]',
  generated_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- 3. 預留同仁自評入口開放開關（預設關閉，待日後開放）
INSERT OR IGNORE INTO unit_settings (key, value, updated_at) VALUES
  ('appraisal_self_review_open', '0', '2026-12-24T00:00:00.000Z');
