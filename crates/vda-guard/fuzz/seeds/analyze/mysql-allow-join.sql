SELECT o.id, GROUP_CONCAT(i.name) FROM shop.orders o LEFT JOIN shop.items i USING (id) GROUP BY o.id
