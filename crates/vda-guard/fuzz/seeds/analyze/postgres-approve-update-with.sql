WITH w AS (SELECT id FROM shop.y) UPDATE shop.x SET a = 1 WHERE id IN (SELECT id FROM w)
