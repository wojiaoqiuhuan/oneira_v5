ALTER TABLE daily_reports ADD COLUMN weather_code INT NULL;
ALTER TABLE daily_reports ADD COLUMN weather_temp DECIMAL(5,1) NULL;
ALTER TABLE daily_reports ADD COLUMN weather_desc VARCHAR(20) NULL;
