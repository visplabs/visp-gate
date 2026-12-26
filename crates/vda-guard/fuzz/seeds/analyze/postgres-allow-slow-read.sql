SELECT * FROM shop.orders WHERE lower(name) = 'a' AND id NOT IN (SELECT id FROM shop.y) ORDER BY random() OFFSET 10000
