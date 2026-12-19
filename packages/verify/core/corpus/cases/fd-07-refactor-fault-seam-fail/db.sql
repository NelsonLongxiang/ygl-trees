CREATE TABLE fault_injection_runs (run_id TEXT, batch TEXT, entry_path TEXT, fault_kind TEXT, leaked_copies INTEGER, fault_test_pinned INTEGER);
CREATE TABLE http_security_probes (probe_id TEXT, batch TEXT, used_server_allowlist INTEGER, status_code INTEGER);

INSERT INTO fault_injection_runs VALUES ('f1', 'r1', 'cli', 'retain_unwritable', 0, 1), ('f2', 'r1', 'tree', 'retain_unwritable', 1, 0), ('f3', 'r1', 'http', 'snapshot_copy_fail', 0, 1);
INSERT INTO http_security_probes VALUES ('h1', 'r1', 0, 422), ('h2', 'r1', 1, 500);
