-- Extend tender_specs with uploader display name, content hash, detected doc version label & date
ALTER TABLE tender_specs ADD COLUMN uploaded_by_name TEXT NOT NULL DEFAULT '';
ALTER TABLE tender_specs ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE tender_specs ADD COLUMN doc_version_label TEXT NOT NULL DEFAULT '';
ALTER TABLE tender_specs ADD COLUMN doc_date TEXT NOT NULL DEFAULT '';

-- Spec revision history table (preserves prior versions on overwrite/upgrade)
CREATE TABLE IF NOT EXISTS tender_spec_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  spec_id INTEGER NOT NULL,
  project_tag TEXT NOT NULL,
  title TEXT NOT NULL,
  file_name TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  char_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL DEFAULT '',
  doc_version_label TEXT NOT NULL DEFAULT '',
  doc_date TEXT NOT NULL DEFAULT '',
  uploaded_by TEXT NOT NULL DEFAULT '',
  uploaded_by_name TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_spec_revisions_spec ON tender_spec_revisions (spec_id, version DESC);
