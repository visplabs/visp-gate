SELECT o.id, count(*) FROM shop.orders o JOIN shop.items i ON i.order_id = o.id WHERE i.qty > 1 GROUP BY o.id HAVING count(*) > 2
