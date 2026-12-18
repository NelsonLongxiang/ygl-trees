CREATE TABLE orders (id INTEGER PRIMARY KEY, batch TEXT, status TEXT);
INSERT INTO orders (id, batch, status) VALUES (1, 'b1', 'ok'), (2, 'b1', 'ok');
CREATE TABLE policy (id INTEGER PRIMARY KEY, limit_n INTEGER);
