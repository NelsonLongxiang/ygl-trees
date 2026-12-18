CREATE TABLE union_branch_probes (probe_id TEXT, batch TEXT, branch TEXT, injected_field TEXT, accepted INTEGER);
CREATE TABLE nondisclosure_probes (probe_id TEXT, batch TEXT, view_kind TEXT, sensitive_field TEXT, accepted INTEGER);

INSERT INTO union_branch_probes VALUES ('u1', 'r1', 'publishSuccess', 'status', 1), ('u2', 'r1', 'immutableResult', 'intent_match', 1);
INSERT INTO nondisclosure_probes VALUES ('n1', 'r1', 'key_only_found', 'canonical_intent', 1), ('n2', 'r1', 'match_conflict', 'result_json', 1), ('n3', 'r1', 'error', 'intent_schema_id', 1);
