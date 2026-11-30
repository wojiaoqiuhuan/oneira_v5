CREATE TABLE IF NOT EXISTS monthly_costs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  store_id INT NOT NULL,
  `month` CHAR(7) NOT NULL,
  material_cost DECIMAL(14,2) NOT NULL DEFAULT 0,
  packaging_cost DECIMAL(14,2) NOT NULL DEFAULT 0,
  labor_social DECIMAL(14,2) NOT NULL DEFAULT 0,
  dorm_fee DECIMAL(14,2) NOT NULL DEFAULT 0,
  rent_commission DECIMAL(14,2) NOT NULL DEFAULT 0,
  rent_fixed DECIMAL(14,2) NOT NULL DEFAULT 0,
  marketing_fee DECIMAL(14,2) NOT NULL DEFAULT 0,
  utilities_fee DECIMAL(14,2) NOT NULL DEFAULT 0,
  office_fee DECIMAL(14,2) NOT NULL DEFAULT 0,
  supplies_cost DECIMAL(14,2) NOT NULL DEFAULT 0,
  storage_fee DECIMAL(14,2) NOT NULL DEFAULT 0,
  payment_fee DECIMAL(14,2) NOT NULL DEFAULT 0,
  other_fee DECIMAL(14,2) NOT NULL DEFAULT 0,
  transport_fee DECIMAL(14,2) NOT NULL DEFAULT 0,
  depreciation DECIMAL(14,2) NOT NULL DEFAULT 0,
  non_operating_income DECIMAL(14,2) NOT NULL DEFAULT 0,
  non_operating_expense DECIMAL(14,2) NOT NULL DEFAULT 0,
  income_tax DECIMAL(14,2) NOT NULL DEFAULT 0,
  vat DECIMAL(14,2) NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_monthly_costs_store_month (store_id, `month`),
  CONSTRAINT fk_monthly_costs_store FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS staff (
  id INT AUTO_INCREMENT PRIMARY KEY,
  store_id INT NULL,
  name VARCHAR(120) NOT NULL,
  `group` ENUM('front','kitchen','hq') NOT NULL DEFAULT 'front',
  employment_type ENUM('full','part') NOT NULL DEFAULT 'full',
  monthly_base DECIMAL(14,2) NOT NULL DEFAULT 0,
  workdays_per_month INT NOT NULL DEFAULT 26,
  position VARCHAR(120) NOT NULL DEFAULT '',
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_staff_store_name (store_id, name),
  CONSTRAINT fk_staff_store FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS work_hours (
  id INT AUTO_INCREMENT PRIMARY KEY,
  staff_id INT NOT NULL,
  work_date DATE NOT NULL,
  hours DECIMAL(5,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_work_hours_staff_date (staff_id, work_date),
  CONSTRAINT fk_work_hours_staff FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE CASCADE
);
INSERT INTO report_fields(label,`key`,field_type,unit,required,sort_order)
SELECT '生产报废','productionWaste','number','元',0,COALESCE(m.max_sort,0)+1 FROM (SELECT MAX(sort_order) AS max_sort FROM report_fields) m
WHERE NOT EXISTS (SELECT 1 FROM report_fields WHERE `key`='productionWaste');
INSERT INTO report_fields(label,`key`,field_type,unit,required,sort_order)
SELECT '晚间报废','eveningWaste','number','元',0,COALESCE(m.max_sort,0)+1 FROM (SELECT MAX(sort_order) AS max_sort FROM report_fields) m
WHERE NOT EXISTS (SELECT 1 FROM report_fields WHERE `key`='eveningWaste');
INSERT INTO report_fields(label,`key`,field_type,unit,required,sort_order)
SELECT '打卡及其他报废','checkinWaste','number','元',0,COALESCE(m.max_sort,0)+1 FROM (SELECT MAX(sort_order) AS max_sort FROM report_fields) m
WHERE NOT EXISTS (SELECT 1 FROM report_fields WHERE `key`='checkinWaste');
INSERT INTO report_fields(label,`key`,field_type,unit,required,sort_order)
SELECT '试卖报废','trialSaleWaste','number','元',0,COALESCE(m.max_sort,0)+1 FROM (SELECT MAX(sort_order) AS max_sort FROM report_fields) m
WHERE NOT EXISTS (SELECT 1 FROM report_fields WHERE `key`='trialSaleWaste');
