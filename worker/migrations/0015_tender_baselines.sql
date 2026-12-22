-- Migration 0015: Per-project Stage 1 Review Baseline (shared across team)
CREATE TABLE IF NOT EXISTS tender_project_baselines (
  project_tag TEXT PRIMARY KEY,
  baseline_text TEXT NOT NULL DEFAULT '',
  covered_specs_json TEXT NOT NULL DEFAULT '[]',
  spec_fingerprint TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_by_name TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
