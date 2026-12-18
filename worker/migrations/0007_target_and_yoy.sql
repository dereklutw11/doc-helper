-- Add team annual profit target setting and per-project previous-year same-month YTD profit for YoY comparison
INSERT OR IGNORE INTO unit_settings (key, value, updated_at)
VALUES ('annual_profit_target', '0', '2026-12-18T00:00:00.000Z');

ALTER TABLE managed_projects ADD COLUMN prev_year_same_month_profit REAL NOT NULL DEFAULT 0;
ALTER TABLE managed_projects ADD COLUMN prev_year_same_month_ym TEXT NOT NULL DEFAULT '';
