CREATE TABLE d1_schemas (schema_id TEXT, batch TEXT, sha256 TEXT);
CREATE TABLE d2_schemas (schema_id TEXT, sha256 TEXT);
CREATE TABLE output_series_reads (series_id TEXT, batch TEXT, max_version_rows INTEGER, reported_state TEXT);

INSERT INTO d1_schemas VALUES ('append.publish.req', 'r1', 'h1'), ('append.publish.res', 'r1', 'h2'), ('receipt.query.req', 'r1', 'h3'), ('receipt.query.res', 'r1', 'h4');
INSERT INTO d2_schemas VALUES ('append.publish.req', 'h1'), ('append.publish.res', 'd2_bad'), ('receipt.query.req', 'h3'), ('receipt.query.res', 'd2_bad2');
INSERT INTO output_series_reads VALUES ('ser_ok', 'r1', 1, 'present'), ('ser_tie', 'r1', 2, 'present');
