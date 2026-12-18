-- 1. Extend user_permissions with org hierarchy for 工作分頁 (avoiding duplicate user tables)
ALTER TABLE user_permissions ADD COLUMN org_level TEXT NOT NULL DEFAULT 'engineer';
ALTER TABLE user_permissions ADD COLUMN work_project_scope TEXT NOT NULL DEFAULT '[]';
ALTER TABLE user_permissions ADD COLUMN work_specialty TEXT NOT NULL DEFAULT '[]';

-- 2. Extend tender_specs with version number & updated_at for auto-versioning same-file uploads
ALTER TABLE tender_specs ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tender_specs ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';

-- 3. Default work alert & Teams webhook settings
INSERT OR IGNORE INTO unit_settings (key, value, updated_at)
VALUES ('work_due_soon_days', '3', '2026-12-18T00:00:00.000Z');
INSERT OR IGNORE INTO unit_settings (key, value, updated_at)
VALUES ('work_teams_webhook_url', '', '2026-12-18T00:00:00.000Z');
INSERT OR IGNORE INTO unit_settings (key, value, updated_at)
VALUES ('work_public_to_unit', 'false', '2026-12-18T00:00:00.000Z');

-- 4. Work tasks table
CREATE TABLE IF NOT EXISTS work_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_group TEXT NOT NULL,
  specialty TEXT NOT NULL,
  subsystem TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  progress_note TEXT NOT NULL DEFAULT '',
  assignee_email TEXT NOT NULL DEFAULT '',
  assignee_name TEXT NOT NULL DEFAULT '',
  created_by_email TEXT NOT NULL DEFAULT '',
  created_by_name TEXT NOT NULL DEFAULT '',
  approval_level TEXT NOT NULL DEFAULT 'pe',
  status TEXT NOT NULL DEFAULT 'in_progress',
  due_date TEXT NOT NULL,
  pending_due_date TEXT NOT NULL DEFAULT '',
  due_change_reason TEXT NOT NULL DEFAULT '',
  due_change_status TEXT NOT NULL DEFAULT '',
  extension_count INTEGER NOT NULL DEFAULT 0,
  last_review_note TEXT NOT NULL DEFAULT '',
  submitted_at TEXT NOT NULL DEFAULT '',
  closed_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_tasks_status_due ON work_tasks (status, due_date);
CREATE INDEX IF NOT EXISTS idx_work_tasks_assignee ON work_tasks (assignee_email, status);

-- 5. Work task audit / approval history log
CREATE TABLE IF NOT EXISTS work_task_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  actor_email TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_task_logs_task ON work_task_logs (task_id, created_at DESC);
