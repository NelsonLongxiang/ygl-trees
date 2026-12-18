CREATE TABLE sdk_actions (action_id TEXT, batch TEXT, narrow_required INTEGER, endpoint_guarded INTEGER, advertised_entry TEXT, entry_implemented INTEGER);
CREATE TABLE cli_response_samples (sample_id TEXT, batch TEXT, action_id TEXT, endpoint_type TEXT, schema_accepted INTEGER);

INSERT INTO sdk_actions VALUES ('rel.list', 'r1', 1, 0, 'client', 0), ('task.list', 'r1', 0, 1, 'cli', 1);
INSERT INTO cli_response_samples VALUES ('s1', 'r1', 'rel.list', 'claim:c1', 1), ('s2', 'r1', 'rel.list', 'task:t1', 0);
