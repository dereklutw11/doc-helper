-- Officially open the 工作 tab to all 營運管理組 (is_in_unit = 1) members
INSERT INTO unit_settings (key, value, updated_at)
VALUES ('work_public_to_unit', 'true', '2026-12-18T08:25:00.000Z')
ON CONFLICT(key) DO UPDATE SET value = 'true', updated_at = excluded.updated_at;
