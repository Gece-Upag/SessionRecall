export const schemaVersion = 6

// The v1 and v2 resources tables are the only schema difference before v3.
// Keep the surrounding table definitions in one place so upgrades cannot drift.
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

/**
 * One table holds every proposal, approval and withdrawal. Rows are never
 * deleted: rejected and withdrawn edges stay for audit and for warning about a
 * decision that was already taken. Scope is the bound task, so project-shared
 * resources are never valid endpoints even though recall_read can show them.
 */
export const relationsV3 = `
CREATE TABLE relations (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  project TEXT NOT NULL REFERENCES projects(id),
  task TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('implements','derived_from','contradicts','related_to')),
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  citations TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','active','rejected','withdrawn')),
  proposer TEXT NOT NULL,
  source_session TEXT,
  created TEXT NOT NULL,
  approver TEXT,
  approved_at TEXT,
  rejected_by TEXT,
  rejected_at TEXT,
  reject_reason TEXT,
  withdrawn_by TEXT,
  withdrawn_at TEXT,
  CHECK(source_id <> target_id),
  FOREIGN KEY (project, task) REFERENCES tasks(project, id)
) STRICT;
CREATE INDEX relations_source ON relations(project, task, source_id, status);
CREATE INDEX relations_target ON relations(project, task, target_id, status);
CREATE INDEX relations_pending ON relations(project, task, status, batch_id, created);
CREATE UNIQUE INDEX relations_open ON relations(project, task, type, source_id, target_id)
  WHERE status IN ('pending', 'active');
`

export const schemaV1 = `${schemaBeforeResources}${resourcesV1}${schemaAfterResources}`
export const schemaV2 = `${schemaBeforeResources}${resourcesV2}${resourcesIndexesV2}${schemaAfterResources}`
export const schemaV3 = `${schemaV2}${relationsV3}`

/**
 * Explicit semantic index. Vectors are stored as Float32 BLOBs keyed by the
 * evidence ID and model signature; `digest` is the evidence body digest at
 * index time, so a changed or re-scoped row is ignored instead of trusted.
 */
export const embeddingsV4 = `
CREATE TABLE embeddings (
  evidence_id TEXT NOT NULL,
  project TEXT NOT NULL REFERENCES projects(id),
  task TEXT NOT NULL,
  signature TEXT NOT NULL,
  dimensions INTEGER NOT NULL CHECK(dimensions > 0),
  digest TEXT NOT NULL,
  vector BLOB NOT NULL,
  created TEXT NOT NULL,
  PRIMARY KEY (project, task, evidence_id, signature),
  FOREIGN KEY (project, task) REFERENCES tasks(project, id)
) STRICT;
CREATE INDEX embeddings_scope ON embeddings(project, task, signature);
`

export const schemaV4 = `${schemaV3}${embeddingsV4}`

/**
 * Durable handoff attempts. Phase/status are append-only in spirit (a request
 * is updated, never deleted), so a failed or interrupted handoff stays visible
 * and a retry can reuse its receipt without overwriting a completed one.
 */
export const handoffAttemptsV5 = `
CREATE TABLE handoff_attempts (
  project TEXT NOT NULL,
  task TEXT NOT NULL,
  request_id TEXT NOT NULL,
  expected_revision TEXT,
  revision TEXT,
  host TEXT NOT NULL,
  session TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('started','completed','failed')),
  status TEXT NOT NULL CHECK(status IN ('pending','completed','failed')),
  cut INTEGER NOT NULL CHECK(cut >= 0),
  recoverable INTEGER NOT NULL CHECK(recoverable IN (0,1)),
  error TEXT,
  handoff_id TEXT,
  updated TEXT NOT NULL,
  PRIMARY KEY (project, task, request_id),
  FOREIGN KEY (project, task) REFERENCES tasks(project, id)
) STRICT;
CREATE INDEX handoff_attempts_scope ON handoff_attempts(project, task, updated);
`

export const schemaV5 = `${schemaV4}${handoffAttemptsV5}`

/**
 * Operator-driven parallel task dispatches. Rows only record intent, role,
 * model and status; SessionRecall does not spawn agents or schedule models.
 */
export const dispatchesV6 = `
CREATE TABLE task_dispatches (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL REFERENCES projects(id),
  task TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  role TEXT NOT NULL,
  model TEXT NOT NULL,
  fallback_model TEXT,
  status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled')),
  source TEXT NOT NULL,
  summary TEXT,
  error TEXT,
  parent TEXT,
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  FOREIGN KEY (project, task) REFERENCES tasks(project, id)
) STRICT;
CREATE INDEX task_dispatches_scope ON task_dispatches(project, task, status, created);
CREATE INDEX task_dispatches_batch ON task_dispatches(project, batch_id, created);
CREATE TABLE dispatch_batches (
  project TEXT NOT NULL REFERENCES projects(id),
  request_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  result TEXT NOT NULL,
  created TEXT NOT NULL,
  PRIMARY KEY (project, request_id)
) STRICT;
`

export const schema = `${schemaV5}${dispatchesV6}`