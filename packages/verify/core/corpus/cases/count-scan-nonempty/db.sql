CREATE TABLE orders (id INTEGER PRIMARY KEY, batch TEXT, status TEXT);
INSERT INTO orders (id, batch, status) VALUES
  (1, 'b1', 'ok'),
  (2, 'b1', 'ok'),
  (3, 'b1', 'err'),
  (4, 'b2', 'ok'),
  (5, 'b2', 'ok'),
  (6, 'b2', 'ok'),
  (7, 'b2', 'err'),
  (8, 'b2', 'missing');
