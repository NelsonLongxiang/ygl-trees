CREATE TABLE custody_access_probes (probe_id TEXT, batch TEXT, project_deleted INTEGER, role TEXT, requested_op TEXT, allowed INTEGER);
CREATE TABLE table_counts_before (table_name TEXT, batch TEXT, row_count INTEGER);
CREATE TABLE table_counts_after (table_name TEXT, row_count INTEGER);
CREATE TABLE shutdown_tx_probes (probe_id TEXT, batch TEXT, phase TEXT, outcome_known INTEGER, post_close_borrow_allowed INTEGER);

INSERT INTO custody_access_probes VALUES ('a1', 'r1', 1, 'default', 'read', 0), ('a2', 'r1', 1, 'custody', 'read', 1), ('a3', 'r1', 1, 'custody', 'write', 0);
INSERT INTO table_counts_before VALUES ('artifacts', 'r1', 12), ('command_receipts', 'r1', 4);
INSERT INTO table_counts_after VALUES ('artifacts', 12), ('command_receipts', 4);
INSERT INTO shutdown_tx_probes VALUES ('s1', 'r1', 'invocation_close', 1, 0), ('s2', 'r1', 'owner_close', 1, 0);
