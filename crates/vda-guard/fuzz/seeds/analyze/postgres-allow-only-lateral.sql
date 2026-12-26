SELECT * FROM ONLY (shop.orders) o, LATERAL (VALUES (o.id)) v(e)
