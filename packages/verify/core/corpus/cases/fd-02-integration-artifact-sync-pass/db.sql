CREATE TABLE merge_checks (pr_id TEXT, batch TEXT, target_base TEXT, conflict_hunks INTEGER);
CREATE TABLE contract_sources (artifact_key TEXT, batch TEXT, sha256 TEXT);
CREATE TABLE generated_artifacts (artifact_key TEXT, sha256 TEXT);

INSERT INTO merge_checks VALUES ('pr537', 'r1', 'origin/master', 0), ('pr540', 'r1', 'origin/master', 0);
INSERT INTO contract_sources VALUES ('types.generated.ts', 'r1', 'aaa111'), ('verify/meta.json', 'r1', 'bbb222');
INSERT INTO generated_artifacts VALUES ('types.generated.ts', 'aaa111'), ('verify/meta.json', 'bbb222');
