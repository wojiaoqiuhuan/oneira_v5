CREATE TABLE IF NOT EXISTS pl_forecasts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  store_id INT NOT NULL,
  `month` CHAR(7) NOT NULL,
  field VARCHAR(40) NOT NULL,
  kind ENUM('pct','amount') NOT NULL DEFAULT 'pct',
  value DECIMAL(12,4) NOT NULL DEFAULT 0,
  locked TINYINT(1) NOT NULL DEFAULT 0,
  source ENUM('auto','manual') NOT NULL DEFAULT 'auto',
  updated_by VARCHAR(120) NOT NULL DEFAULT '',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pl_forecasts_store_month_field (store_id, `month`, field),
  CONSTRAINT fk_pl_forecasts_store FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
);
