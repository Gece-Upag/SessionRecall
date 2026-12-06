import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { canonical, eventId, sha256, validateDraft } from '../core/model.js'
import { relationLimits, relationSummary, type RelationCitation, type RelationType } from './relations.js'
import { schemaVersion } from './schema.js'
import type { MemoryStore } from './store.js'

const tables = {
  projects: ['id', 'root', 'current_revision'],
  tasks: ['project', 'id', 'current_revision'],
  bindings: ['host', 'session', 'project', 'task'],
  revisions: ['id', 'project', 'task', 'parent', 'session', 'created', 'body'],
  archive_watermarks: ['host', 'session', 'end_seq'],
  events: ['id', 'host', 'session', 'seq', 'type', 'observed_at', 'inherited', 'body', 'digest', 'original', 'completeness', 'searchable'],
  resources: [
    'id', 'project', 'task', 'label', 'body', 'created', 'parent', 'withdrawn_at', 'withdrawn_by',
    'writer', 'source_session', 'source_evidence_id', 'possible_duplicate_of',
  ],
  handoffs: ['id', 'project', 'task', 'revision', 'host', 'session', 'end_seq', 'evidence_ids', 'created'],
  handoff_attempts: [
    'project', 'task', 'request_id', 'expected_revision', 'revision', 'host', 'session',
    'phase', 'status', 'cut', 'recoverable', 'error', 'handoff_id', 'updated',
  ],
  task_dispatches: [
    'id', 'project', 'task', 'batch_id', 'role', 'model', 'fallback_model', 'status',
    'source', 'summary', 'error', 'parent', 'created', 'updated',
  ],
  dispatch_batches: ['project', 'request_id', 'digest', 'result', 'created'],
  receipts: ['project', 'task', 'operation', 'request_id', 'digest', 'result'],
  rule_proposals: ['id', 'scope', 'expected', 'body', 'digest', 'source_session', 'created'],
  rule_revisions: ['id', 'proposal', 'scope', 'parent', 'digest', 'body', 'approver', 'approved_at'],
  active_rules: ['scope', 'revision'],
  relations: [
    'id', 'batch_id', 'project', 'task', 'type', 'source_id', 'target_id', 'reason', 'citations',
    'summary', 'status', 'proposer', 'source_session', 'created', 'approver', 'approved_at',
    'rejected_by', 'rejected_at', 'reject_reason', 'withdrawn_by', 'withdrawn_at',
  ],
} as const

type Table = keyof typeof tables
const tablesV1: Record<Table, readonly string[]> = {
  ...tables,
  resources: ['id', 'project', 'task', 'label', 'body', 'created'],
}
const header = { format: 'sessionrecall-jsonl', schemaVersion }
type Value = string | number | null

export function exportBackup(store: MemoryStore, path: string) {
  const destination = resolve(path)
  const temporary = join(dirname(destination), '.' + basename(path) + '.' + randomUUID())
  const fd = openSync(temporary, 'wx', 0o600)
  const hash = createHash('sha256')
  let count = 0
  const write = (value: unknown) => {
    const line = canonical(value) + '\n'
    hash.update(line)
    writeFileSync(fd, line, 'utf8')
  }
  try {
    try {
      store.database.exec('BEGIN')
      try {
        write(header)
        for (const [table, fields] of Object.entries(tables)) {
          for (const row of store.database.prepare(`SELECT ${fields.join(',')} FROM ${table} ORDER BY rowid`).iterate()) {
            write({ table, values: fields.map(field => row[field]) })
            count++
          }
        }
        store.database.exec('COMMIT')
      } catch (error) {
        store.database.exec('ROLLBACK')
        throw error
      }
      writeFileSync(fd, canonical({ rows: count, sha256: hash.digest('hex') }) + '\n', 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    // Link publishes the completed backup and refuses to replace an existing destination.
    linkSync(temporary, destination)
    return { path: destination, rows: count }
  } finally {
    unlinkSync(temporary)
  }
}

function validateRelations(store: MemoryStore) {
  const rows = store.all<{
    id: string; project: string; task: string; source_id: string; target_id: string; citations: string
  }>('SELECT id,project,task,source_id,target_id,citations FROM relations')
  for (const row of rows) {
    const citations = JSON.parse(row.citations) as RelationCitation[]
    for (const id of [row.source_id, row.target_id, ...citations.map(citation => citation.evidenceId)]) {
      const exists = id.startsWith('resource:')
        ? store.one('SELECT 1 FROM resources WHERE id=? AND project=? AND task=?', id, row.project, row.task)
        : id.startsWith('revision:')
          ? store.one('SELECT 1 FROM revisions WHERE id=? AND project=? AND task=?',
            id.slice('revision:'.length), row.project, row.task)
          : store.one(`SELECT 1 FROM events e JOIN bindings b USING(host,session)
              WHERE e.id=? AND b.project=? AND b.task=?`, id, row.project, row.task)
      // Withdrawn or superseded history is allowed; the row only has to exist
      // in the same task the relation belongs to.
      if (!exists) throw new Error('Backup has inconsistent relation endpoints')
    }
  }
}

function validatePointers(store: MemoryStore) {
  const invalidQueries = [
    `SELECT p.id FROM projects p LEFT JOIN revisions r ON r.id=p.current_revision
       WHERE p.current_revision IS NOT NULL AND (r.id IS NULL OR r.project<>p.id OR r.task IS NOT NULL)`,
    `SELECT t.id FROM tasks t LEFT JOIN revisions r ON r.id=t.current_revision
       WHERE t.current_revision IS NOT NULL AND (r.id IS NULL OR r.project<>t.project OR r.task IS NOT t.id)`,
    `SELECT h.id FROM handoffs h JOIN revisions r ON r.id=h.revision JOIN bindings b ON b.host=h.host AND b.session=h.session
       WHERE r.project<>h.project OR r.task IS NOT h.task OR b.project<>h.project OR b.task<>h.task`,
    `SELECT e.id FROM events e LEFT JOIN archive_watermarks w USING(host,session)
       WHERE w.end_seq IS NULL OR e.seq>=w.end_seq`,
    `SELECT w.session FROM archive_watermarks w WHERE w.end_seq<>(SELECT count(*) FROM events e WHERE e.host=w.host AND e.session=w.session)`,
    `SELECT a.scope FROM active_rules a JOIN rule_revisions r ON a.revision=r.id WHERE a.scope<>r.scope`,
    `SELECT r.id FROM resources r JOIN resources p ON p.id=r.parent
       WHERE p.project<>r.project OR p.task IS NOT r.task OR p.id=r.id`,
    `SELECT r.id FROM resources r JOIN resources d ON d.id=r.possible_duplicate_of
       WHERE d.project<>r.project OR d.task IS NOT r.task OR d.id=r.id`,
    `SELECT id FROM resources WHERE parent=id OR possible_duplicate_of=id`,
    `SELECT id FROM resources WHERE (withdrawn_at IS NULL) <> (withdrawn_by IS NULL)`,
  ]
  if (invalidQueries.some(query => store.one(query)) || store.one('PRAGMA foreign_key_check')) {
    throw new Error('Backup has inconsistent references or archive watermarks')
  }
}

export function importBackup(store: MemoryStore, path: string) {
  const file = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path))
  const lines = file.trimEnd().split('\n')
  const manifest = JSON.parse(lines.pop() ?? '{}')
  const parsedHeader = JSON.parse(lines[0] ?? '{}') as { format?: unknown; schemaVersion?: unknown }
  if (parsedHeader.format !== header.format
      || (parsedHeader.schemaVersion !== 1 && parsedHeader.schemaVersion !== 2
        && parsedHeader.schemaVersion !== 3 && parsedHeader.schemaVersion !== 4
        && parsedHeader.schemaVersion !== 5 && parsedHeader.schemaVersion !== schemaVersion)) {
    throw new Error('Backup format is unsupported')
  }
  if (manifest.rows !== lines.length - 1 || manifest.sha256 !== sha256(lines.join('\n') + '\n')) {
    throw new Error('Backup format or checksum is invalid')
  }
  const layout = parsedHeader.schemaVersion === 1 ? tablesV1 : tables
  return store.write(() => {
    if (Object.keys(tables).some(table => store.one(`SELECT 1 FROM ${table} LIMIT 1`))) {
      throw new Error('Import requires an empty SessionRecall store')
    }
    for (const line of lines.slice(1)) {
      const { table, values } = JSON.parse(line) as { table: Table; values: Value[] }
      if (!Object.hasOwn(tables, table) || !Array.isArray(values) || layout[table].length !== values.length
          || values.some(value => value !== null && typeof value !== 'string' && !Number.isSafeInteger(value))) {
        throw new Error('Invalid backup row')
      }
      if (table === 'events') {
        const [id, host, session, seq, type, , , event, digest] = values as [string, string, string, number, string, unknown, unknown, string, string]
        const parsed = JSON.parse(event)
        if (id !== eventId(host, session, seq) || parsed.seq !== seq || parsed.type !== type || sha256(event) !== digest) {
          throw new Error('Backup evidence does not match its identity or digest')
        }
      }
      if (table === 'revisions') validateDraft(JSON.parse(String(values[6])))
      if (table === 'relations') {
        if (typeof parsedHeader.schemaVersion !== 'number' || parsedHeader.schemaVersion < 3) {
          throw new Error('Backup format is unsupported: relations require schema v3 or newer')
        }
        const [id, , project, task, type, source, target, reason, citations, summary] =
          values as [string, string, string, string, string, string, string, string, string, string]
        const parsed = JSON.parse(citations) as RelationCitation[]
        if (!Array.isArray(parsed)
          || parsed.length < 1 || parsed.length > relationLimits.citationsPerRelation
          || parsed.some(citation => citation === null || typeof citation !== 'object'
            || typeof citation.evidenceId !== 'string' || typeof citation.quote !== 'string')
          || relationSummary({ project, task, type: type as RelationType, source, target, reason, citations: parsed }) !== summary) {
          throw new Error(`Invalid relation summary: ${id}`)
        }
      }
      if (table === 'rule_proposals' && sha256(String(values[3])) !== values[4]) throw new Error('Invalid rule proposal digest')
      if (table === 'rule_revisions' && sha256(String(values[5])) !== values[4]) throw new Error('Invalid approved rule digest')
      store.run(`INSERT INTO ${table}(${layout[table].join(',')}) VALUES(${values.map(() => '?').join(',')})`, ...values)
    }
    validatePointers(store)
    validateRelations(store)
    store.run("INSERT INTO event_text(id,body) SELECT id,searchable FROM events WHERE searchable<>''")
    return { rows: manifest.rows }
  })
}
