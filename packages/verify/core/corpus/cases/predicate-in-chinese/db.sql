create table items (id integer primary key, kind text);
insert into items (id,kind) values (1,'甲类'),(2,'乙类'),(3,'丙类');
create table expected_kinds (kind text);
insert into expected_kinds (kind) values ('甲类'),('乙类');
