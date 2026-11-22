export const schemaVersion = 2

// The v1 and v2 resources tables are the only schema difference. Keep the
// surrounding table definitions in one place so upgrades cannot drift.
const schemaBeforeResources = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, current_revision TEXT
) STRICT;
CREATE TABLE tasks (
  project TEXT NOT NULL REFERENCES projects(id), id TEXT NOT NULL, current_revision TEXT,
  PRIMARY KEY (project, id)
) STRICT;
CREATE TABLE bindings (
  host TEXT NOT NULL, session TEXT NOT NULL, project TEXT NOT NULL, task TEXT NOT NULL,
  PRIMARY KEY (host, session), FOREIGN KEY (project, task) REFERENCES tasks(project, id)
) STRICT;
CREATE TABLE revisions (
  id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), task TEXT,
  parent TEXT REFERENCES revisions(id), session TEXT, created TEXT NOT NULL, body TEXT NOT NULL,
  FOREIGN KEY (project, task) REFERENCES tasks(project, id)
) STRICT;
CREATE INDEX revisions_scope ON revisions(project, task, created);
CREATE TABLE archive_watermarks (
  host TEXT NOT NULL, session TEXT NOT NULL, end_seq INTEGER NOT NULL CHECK(end_seq >= 0),
  PRIMARY KEY (host, session), FOREIGN KEY (host, session) REFERENCES bindings(host, session)
) STRICT;
CREATE TABLE events (
  id TEXT PRIMARY KEY, host TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq >= 0),
  type TEXT NOT NULL, observed_at TEXT NOT NULL, inherited INTEGER NOT NULL CHECK(inherited IN (0,1)),
  body TEXT NOT NULL, digest TEXT NOT NULL, original TEXT, completeness TEXT NOT NULL,
  searchable TEXT NOT NULL,
  UNIQUE (host, session, seq), FOREIGN KEY (host, session) REFERENCES bindings(host, session)
) STRICT;
CREATE VIRTUAL TABLE event_text USING fts5(id UNINDEXED, body, tokenize='trigram');
`

const resourcesV1 = `
CREATE TABLE resources (
  id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), task TEXT,
  label TEXT NOT NULL, body TEXT NOT NULL, created TEXT NOT NULL,
  FOREIGN KEY (project, task) REFERENCES tasks(project, id)
) STRICT;
CREATE INDEX resources_scope ON resources(project, task, created);
`

export const resourcesV2 = `
CREATE TABLE resources (
  id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), task TEXT,
  label TEXT NOT NULL, body TEXT NOT NULL, created TEXT NOT NULL,
  parent TEXT REFERENCES resources(id),
  withdrawn_at TEXT, withdrawn_by TEXT,
  writer TEXT, source_session TEXT, source_evidence_id TEXT,
  possible_duplicate_of TEXT REFERENCES resources(id),
  FOREIGN KEY (project, task) REFERENCES tasks(project, id)
) STRICT;
`

export const resourcesIndexesV2 = `
CREATE INDEX resources_scope ON resources(project, task, created);
CREATE INDEX resources_active_scope ON resources(project, task, created) WHERE withdrawn_at IS NULL;
CREATE UNIQUE INDEX resources_one_successor ON resources(parent) WHERE parent IS NOT NULL;
`

const schemaAfterResources = `
CREATE TABLE handoffs (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL, revision TEXT NOT NULL REFERENCES revisions(id),
  host TEXT NOT NULL, session TEXT NOT NULL, end_seq INTEGER NOT NULL,
  evidence_ids TEXT NOT NULL, created TEXT NOT NULL,
  FOREIGN KEY (project, task) REFERENCES tasks(project, id),
  FOREIGN KEY (host, session) REFERENCES bindings(host, session)
) STRICT;
CREATE INDEX handoffs_scope ON handoffs(project, task, created);
CREATE TABLE receipts (
  project TEXT NOT NULL, task TEXT NOT NULL, operation TEXT NOT NULL, request_id TEXT NOT NULL,
  digest TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY (project, task, operation, request_id),
  FOREIGN KEY (project, task) REFERENCES tasks(project, id)
) STRICT;
CREATE TABLE rule_proposals (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, expected TEXT, body TEXT NOT NULL,
  digest TEXT NOT NULL, source_session TEXT, created TEXT NOT NULL
) STRICT;
CREATE TABLE rule_revisions (
  id TEXT PRIMARY KEY, proposal TEXT NOT NULL UNIQUE REFERENCES rule_proposals(id), scope TEXT NOT NULL,
  parent TEXT REFERENCES rule_revisions(id), digest TEXT NOT NULL, body TEXT NOT NULL,
  approver TEXT NOT NULL, approved_at TEXT NOT NULL
) STRICT;
CREATE TABLE active_rules (scope TEXT PRIMARY KEY, revision TEXT NOT NULL REFERENCES rule_revisions(id)) STRICT;
`

export const schemaV1 = `${schemaBeforeResources}${resourcesV1}${schemaAfterResources}`
export const schema = `${schemaBeforeResources}${resourcesV2}${resourcesIndexesV2}${schemaAfterResources}`
