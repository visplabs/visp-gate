SELECT id, sum(qty) OVER (PARTITION BY order_id ORDER BY id) FROM shop.items
