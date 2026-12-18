-- 允許管理員於「權限」分頁，針對特定「其他組別（is_in_unit = 0）」同仁個別開放使用「工作」分頁（不計入營運管理組人數）
ALTER TABLE user_permissions ADD COLUMN can_access_work INTEGER NOT NULL DEFAULT 0;
