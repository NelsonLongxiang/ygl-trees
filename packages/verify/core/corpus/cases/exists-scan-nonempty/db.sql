CREATE TABLE orders (id INTEGER PRIMARY KEY, batch TEXT, status TEXT);
INSERT INTO orders (id, batch, status) VALUES
  (1, 'b1', 'ok'),
  (2, 'b1', 'pending'),
  (3, 'b1', 'pending'),
  (4, 'b2', 'ok'),
  (5, 'b2', 'bad'),
  (6, 'b2', 'bad'),
  (7, 'b2', 'pending');
