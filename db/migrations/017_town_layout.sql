/* V5.3.30 · 迁移 017：小镇坐标系从“1 格 = 10 世界像素”换成等距瓦片（1 格 = 半个瓦片 32×16）。
   8 栋真实建筑（b-hq / b-factory / b-store-*）不在这里动，由 server.js 的 seedTownBuildings
   按门店表顺序用旧值守卫换算（只动仍是旧种子值的行，用户拖动过的行不动）。
   这里只换算管理员在 V5.3.29 里新建的其他建筑行：旧世界按比例映射进新城市
   （旧 1600×1000 → 新世界 x -672~1760、y 130~1218），再用等距反算回瓦片格子；
   换算后尺寸取足迹宽、深固定 2 半格。017 只执行一次，之后新建的行已是新单位，不再经过这里。 */
UPDATE town_buildings t
JOIN (
  SELECT building_id,
    LEAST(60, GREATEST(-16, ROUND((((-672 + (grid_x * 10 + size_w * 5) * 1.52) - 800) / 32) + grid_y * 0.68))) AS nx,
    LEAST(76, GREATEST(0, ROUND(grid_y * 0.68 - (((-672 + (grid_x * 10 + size_w * 5) * 1.52) - 800) / 32)))) AS ny,
    LEAST(38, GREATEST(2, ROUND(size_w * 10 / 32))) AS nw
  FROM town_buildings
  WHERE building_id NOT IN ('b-hq', 'b-factory') AND building_id NOT LIKE 'b-store-%'
) s ON s.building_id = t.building_id
SET t.grid_x = s.nx, t.grid_y = s.ny, t.size_w = s.nw, t.size_h = 2;
