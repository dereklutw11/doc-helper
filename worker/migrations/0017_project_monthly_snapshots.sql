CREATE TABLE IF NOT EXISTS project_monthly_snapshots (
  proj_no TEXT NOT NULL,
  data_ym TEXT NOT NULL,
  dept_service_fee REAL NOT NULL DEFAULT 0,
  budget_amount REAL NOT NULL DEFAULT 0,
  actual_progress REAL NOT NULL DEFAULT 0,
  recognized_progress REAL NOT NULL DEFAULT 0,
  cost_progress REAL NOT NULL DEFAULT 0,
  cum_recognized_amount REAL NOT NULL DEFAULT 0,
  cum_actual_cost REAL NOT NULL DEFAULT 0,
  outsourcing_payable REAL NOT NULL DEFAULT 0,
  cum_billed_amount REAL NOT NULL DEFAULT 0,
  cum_collected_amount REAL NOT NULL DEFAULT 0,
  cost_salary REAL NOT NULL DEFAULT 0,
  cost_support REAL NOT NULL DEFAULT 0,
  cost_indirect REAL NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'sync',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (proj_no, data_ym)
);

CREATE INDEX IF NOT EXISTS idx_project_monthly_snapshots_proj_ym
  ON project_monthly_snapshots (proj_no, data_ym DESC);
