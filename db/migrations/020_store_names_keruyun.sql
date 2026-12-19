-- V5.3.65 · 门店名改成客如云门店名（防导入匹配错，用户 2026-12-19）
-- 只改 stores.name，日报/报货/损益/目标等均按 store_id 关联，不受影响。
-- 幂等：目标名已存在则跳过该条，不报错、不合并门店。高陵不在客如云列表，保持现名不动。
UPDATE stores SET name='沣西吾悦' WHERE name='沣西吾悦店' AND NOT EXISTS (SELECT 1 FROM (SELECT id FROM stores WHERE name='沣西吾悦') t);
UPDATE stores SET name='咸阳财富中心' WHERE name='咸阳店' AND NOT EXISTS (SELECT 1 FROM (SELECT id FROM stores WHERE name='咸阳财富中心') t);
UPDATE stores SET name='咸阳财富中心' WHERE name='咸阳' AND NOT EXISTS (SELECT 1 FROM (SELECT id FROM stores WHERE name='咸阳财富中心') t);
UPDATE stores SET name='华清池' WHERE name='华清池店' AND NOT EXISTS (SELECT 1 FROM (SELECT id FROM stores WHERE name='华清池') t);
UPDATE stores SET name='阎良' WHERE name='阎良店' AND NOT EXISTS (SELECT 1 FROM (SELECT id FROM stores WHERE name='阎良') t);
UPDATE stores SET name='奥莱' WHERE name='奥莱店' AND NOT EXISTS (SELECT 1 FROM (SELECT id FROM stores WHERE name='奥莱') t);
UPDATE stores SET name='渭南吾悦' WHERE name='渭南吾悦店' AND NOT EXISTS (SELECT 1 FROM (SELECT id FROM stores WHERE name='渭南吾悦') t);
-- 小镇建筑名同步（建筑行 name 存的是旧店名副本，按 business_id 对齐新店名）
UPDATE town_buildings b JOIN stores s ON s.id=b.business_id SET b.name=s.name WHERE b.business_id IS NOT NULL AND b.name<>s.name AND s.name IN ('沣西吾悦','咸阳财富中心','华清池','阎良','奥莱','渭南吾悦');
