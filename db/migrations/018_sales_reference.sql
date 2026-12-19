-- V5.3.53 · 排产报货参考销量（客如云导出导入，非实时直连）
CREATE TABLE IF NOT EXISTS sales_reference (
  id INT AUTO_INCREMENT PRIMARY KEY,
  store_id INT NOT NULL,
  product_name VARCHAR(160) NOT NULL,
  category VARCHAR(120) NOT NULL DEFAULT '其他',
  unit_price DECIMAL(12,2) NOT NULL DEFAULT 0,
  sale_date DATE NOT NULL,
  qty DECIMAL(12,2) NOT NULL DEFAULT 0,
  latest_time VARCHAR(5) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_sales_reference_store FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE,
  UNIQUE KEY uq_sales_reference (store_id, product_name, sale_date),
  KEY idx_sales_reference_store_date (store_id, sale_date)
);
CREATE TABLE IF NOT EXISTS sales_reference_imports (
  id INT AUTO_INCREMENT PRIMARY KEY,
  source VARCHAR(255) NOT NULL DEFAULT '',
  updated_label VARCHAR(60) NOT NULL DEFAULT '',
  store_count INT NOT NULL DEFAULT 0,
  product_count INT NOT NULL DEFAULT 0,
  row_count INT NOT NULL DEFAULT 0,
  min_date DATE NULL,
  max_date DATE NULL,
  imported_by INT NULL,
  imported_by_name VARCHAR(120) NOT NULL DEFAULT '',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
