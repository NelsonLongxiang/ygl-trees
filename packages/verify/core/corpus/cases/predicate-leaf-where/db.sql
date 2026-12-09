create table rows (id integer primary key, kind text);
insert into rows (id,kind) values (1,'甲类'),(2,'乙类'),(3,'丙类');
create table expected_hits (n integer);
insert into expected_hits (n) values (1);
