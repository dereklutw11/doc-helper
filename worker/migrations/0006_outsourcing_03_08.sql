-- Split outsourcing estimated settlement & paid amounts into 03 (委辦工作費) and 08 (勞務、酬勞費)
-- Excluding monthly payroll-type items (派遣人員 / 定期人員 / 顧問 / 工讀生) whose unpaid amount is always 0.
ALTER TABLE managed_projects ADD COLUMN outsourcing_est_03 REAL NOT NULL DEFAULT 0;
ALTER TABLE managed_projects ADD COLUMN outsourcing_paid_03 REAL NOT NULL DEFAULT 0;
ALTER TABLE managed_projects ADD COLUMN outsourcing_est_08 REAL NOT NULL DEFAULT 0;
ALTER TABLE managed_projects ADD COLUMN outsourcing_paid_08 REAL NOT NULL DEFAULT 0;
