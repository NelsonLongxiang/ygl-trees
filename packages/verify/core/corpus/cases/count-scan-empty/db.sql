CREATE TABLE orders (id INTEGER PRIMARY KEY, batch TEXT, status TEXT);
INSERT INTO orders (id, batch, status) VALUES (1, 'b1', 'paid'), (2, 'b1', 'bad');
CREATE TABLE policy (id INTEGER PRIMARY KEY, max_allowed INTEGER);
INSERT INTO policy (id, max_allowed) VALUES (1, 5);
