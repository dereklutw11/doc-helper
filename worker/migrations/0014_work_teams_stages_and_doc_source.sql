-- Extend work_tasks with intranet source tracking (來文單 / 洽公會議電話紀要) and unassigned escalation timestamp
ALTER TABLE work_tasks ADD COLUMN source_form_type TEXT NOT NULL DEFAULT '';
ALTER TABLE work_tasks ADD COLUMN source_sheet_no TEXT NOT NULL DEFAULT '';
ALTER TABLE work_tasks ADD COLUMN source_doc_no TEXT NOT NULL DEFAULT '';
ALTER TABLE work_tasks ADD COLUMN source_url TEXT NOT NULL DEFAULT '';
ALTER TABLE work_tasks ADD COLUMN unassigned_escalated_at TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_work_tasks_source_sheet ON work_tasks (source_sheet_no);

-- Default Teams 1-on-1 DM, 3-stage reminder thresholds, unassigned escalation days, and instant event notification
INSERT OR IGNORE INTO unit_settings (key, value, updated_at)
VALUES ('work_teams_mode', 'dm', '2026-12-21T00:00:00.000Z');
INSERT OR IGNORE INTO unit_settings (key, value, updated_at)
VALUES ('work_stage1_days', '7', '2026-12-21T00:00:00.000Z');
INSERT OR IGNORE INTO unit_settings (key, value, updated_at)
VALUES ('work_stage2_days', '3', '2026-12-21T00:00:00.000Z');
INSERT OR IGNORE INTO unit_settings (key, value, updated_at)
VALUES ('work_stage3_days', '1', '2026-12-21T00:00:00.000Z');
INSERT OR IGNORE INTO unit_settings (key, value, updated_at)
VALUES ('work_unassigned_escalate_days', '1', '2026-12-21T00:00:00.000Z');
INSERT OR IGNORE INTO unit_settings (key, value, updated_at)
VALUES ('work_instant_notify', 'true', '2026-12-21T00:00:00.000Z');
