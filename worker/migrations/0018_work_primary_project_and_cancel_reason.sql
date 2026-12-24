-- 1. 權限名單新增「主要歸屬計畫」（單選 proj_no，供工作主管統計分析 0 件同仁檢視與計畫人數一鍵帶入）
ALTER TABLE user_permissions ADD COLUMN primary_project TEXT NOT NULL DEFAULT '';

-- 2. 工作事項新增「移除／免列管原因」（免列管歸檔／誤繕／測試），移除後列入已結案查詢且不計入統計分析
ALTER TABLE work_tasks ADD COLUMN cancel_reason TEXT NOT NULL DEFAULT '';
