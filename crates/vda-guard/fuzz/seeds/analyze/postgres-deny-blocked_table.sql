SELECT * FROM shop.orders WHERE uid IN (SELECT id FROM ONLY users)
