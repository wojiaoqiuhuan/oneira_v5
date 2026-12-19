-- V5.3.64 · 报货参考加试吃/报损量（客如云退菜表桌台=试吃/报损汇总）
-- NULL = 该段试吃报损未导入（旧格式导入），与真 0 区分；小计 = qty + tasting_qty + loss_qty
ALTER TABLE sales_reference ADD COLUMN tasting_qty DECIMAL(12,2) NULL AFTER qty;
ALTER TABLE sales_reference ADD COLUMN loss_qty DECIMAL(12,2) NULL AFTER tasting_qty;
