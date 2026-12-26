CREATE TABLE shop.y (id INT REFERENCES shop.x (id), n INT, FOREIGN KEY (n) REFERENCES shop.z (n))
