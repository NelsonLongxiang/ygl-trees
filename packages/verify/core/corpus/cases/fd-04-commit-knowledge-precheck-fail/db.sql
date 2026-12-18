CREATE TABLE admission_rejections (call_id TEXT, batch TEXT, prior_committed_receipts INTEGER, commit_knowledge TEXT);
CREATE TABLE oversize_match_probes (probe_id TEXT, batch TEXT, payload_bytes INTEGER, limit_bytes INTEGER, key_exists INTEGER, exit_code INTEGER, error_code TEXT);

INSERT INTO admission_rejections VALUES ('c1', 'r1', 1, 'not_committed'), ('c2', 'r1', 0, 'not_committed');
INSERT INTO oversize_match_probes VALUES ('p1', 'r1', 1048577, 1048576, 0, 0, 'not_found'), ('p2', 'r1', 1048577, 1048576, 1, 2, 'usage');
