INSERT INTO report_fields(label, `key`, field_type, unit, required, sort_order, enabled)
VALUES('生产报损', 'productionWaste', 'number', '元', 0, 100, 1)
ON DUPLICATE KEY UPDATE label=VALUES(label), unit=VALUES(unit), enabled=1;
