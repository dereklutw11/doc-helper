-- Shared per-project tender specification / contract requirement library for technical document review
CREATE TABLE IF NOT EXISTS tender_specs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_tag TEXT NOT NULL,
  title TEXT NOT NULL,
  file_name TEXT NOT NULL DEFAULT '',
  content_text TEXT NOT NULL,
  char_count INTEGER NOT NULL DEFAULT 0,
  uploaded_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tender_specs_project ON tender_specs (project_tag, created_at DESC);
