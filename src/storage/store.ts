import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import {
  canonical, eventTypesForSourceType, identifier, normalizeResourceText, readableTypes, requiredText, sha256, validateDraft,
  type Binding, type Draft, type Evidence,
} from '../core/model.js'
import { isTutorial, tutorialPredicate, validateTutorialBody } from '../core/tutorial.js'
import { cosineSimilarity, validateVector, vectorBlob, vectorFromBlob, type SemanticHit } from './semantic.js'
import {
  batchSummary as relationBatchSummary, expandLimits, normalizeRelationEndpoints, relationLimits, relationStatuses,
  relationSummary, relationTypeRank, relationTypes,
  reviewDigest as relationReviewDigest, validateRelationProposal,
  type RelationCitation, type RelationHop, type RelationProposal, type RelationScope, type RelationStatus,
  type RelationTarget, type RelationType,
} from './relations.js'
import { dispatchesV6, embeddingsV4, handoffAttemptsV5, relationsV3, resourcesIndexesV2, resourcesV2, schema, schemaVersion } from './schema.js'
import type { LegacyImportItem } from './legacy.js'

type SqlValue = string | number | null
type Task = { id: string; current_revision: string | null }
type Project = Task & { root: string }
type RevisionRow = { id: string; parent: string | null; session: string | null; created: string; body: string }
type EvidenceRow = {
  id: string; host: string; session: string; seq: number; type: string; inherited: number;
  body: string; original: string | null; completeness: Evidence['completeness']; searchable: string; digest: string
}
interface ReceiptKey {
  binding: RelationScope
  operation: 'save' | 'handoff' | 'resource-save' | 'relation-propose' | 'legacy-resource-import'
  requestId: string
  input: unknown
}
interface HandoffRow {
  id: string; revision: string; host: string; session: string; end_seq: number; evidence_ids: string; created: string
}
type ResourceRow = {
  id: string; project: string; task: string | null; label: string; body: string; created: string
  parent: string | null; withdrawn_at: string | null; withdrawn_by: string | null
  writer: string | null; source_session: string | null; source_evidence_id: string | null
  possible_duplicate_of: string | null
}
interface ResourceReceipt {
  evidenceId: string; sha256: string; parent: string | null; writer: string
  sourceSession: string | null; sourceEvidenceId: string | null
  possibleDuplicateOf: string | null; created: string
}
interface ResourceOptions {
  parent: string | null; writer: string; sourceSession: string | null
  sourceEvidenceId: string | null; possibleDuplicateOf: string | null
}
type RelationRow = {
  id: string; batch_id: string; project: string; task: string; type: RelationProposal['type']
  source_id: string; target_id: string; reason: string; citations: string; summary: string
  status: RelationStatus; proposer: string; source_session: string | null; created: string
  approver: string | null; approved_at: string | null
  rejected_by: string | null; rejected_at: string | null; reject_reason: string | null
  withdrawn_by: string | null; withdrawn_at: string | null
}
interface RelationEndpoint {
  evidenceId: string; kind: 'resource' | 'draft' | 'event' | 'unknown'; type: string
  title: string | null; texts?: string[]; available: boolean; reason: string | null
}
interface ExpandCandidate {
  target: string; type: string; title: string | null; hop: number; conflict: boolean; path: RelationHop[]
}

export const defaultDirectory = () => process.env.SESSIONRECALL_DATA_DIR ?? join(homedir(), '.sessionrecall')
const now = () => new Date().toISOString()

/** Dev/inode snapshot: a replacement at the same path changes this identity. */
export interface StoreFileIdentity {
  dev: bigint
  ino: bigint
}

export function storeFileIdentity(path: string): StoreFileIdentity {
  const stats = statSync(path, { bigint: true })
  return { dev: stats.dev, ino: stats.ino }
}

/**
 * The current-schema tables an existing-only open must find before any write
 * pragma runs. A file that merely claims user_version 6 is not accepted.
 */
const currentSchemaTables = [
  'projects', 'tasks', 'bindings', 'revisions', 'archive_watermarks', 'events', 'resources',
  'handoffs', 'receipts', 'rule_proposals', 'rule_revisions', 'active_rules', 'relations',
  'embeddings', 'handoff_attempts', 'task_dispatches', 'dispatch_batches',
] as const

const currentResourceColumns = [
  'parent', 'withdrawn_at', 'withdrawn_by', 'writer', 'source_session', 'source_evidence_id',
  'possible_duplicate_of',
] as const

function assertCurrentSchemaTables(database: DatabaseSync): void {
  const tables = new Set((database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
    .map(row => row.name))
  const missing = currentSchemaTables.filter(table => !tables.has(table))
  if (missing.length > 0) {
    throw new Error(`Selected database is missing current schema tables: ${missing.join(', ')}`)
  }
  const columns = new Set((database.prepare('PRAGMA table_info(resources)').all() as { name: string }[])
    .map(row => row.name))
  const missingColumns = currentResourceColumns.filter(column => !columns.has(column))
  if (missingColumns.length > 0) {
    throw new Error(`Selected database resources table is missing current columns: ${missingColumns.join(', ')}`)
  }
}

/**
 * SQLite URI opening with mode=rw: an absent file fails instead of being
 * created. Verified against the bundled node:sqlite on this platform.
 */
function existingDatabaseUri(file: string): string {
  const url = pathToFileURL(file)
  url.searchParams.set('mode', 'rw')
  return url.href
}

export interface MemoryStoreOptions {
  /**
   * Internal existing-only entry used by the management MVP. It never calls
   * mkdir and never creates or migrates a database.
   */
  existingCurrent?: {
    databasePath: string
    expectedIdentity?: StoreFileIdentity
  }
}

function inside(root: string, path: string): boolean {
  const difference = relative(root, path)
  return difference === '' || (!isAbsolute(difference) && difference !== '..' && !difference.startsWith('..' + sep))
}

function decodeEvidence(row: EvidenceRow): Evidence {
  return {
    id: row.id, type: row.type, event: row.body, original: row.original ?? undefined,
    completeness: row.completeness, searchable: row.searchable,
    derived: row.searchable === '',
    origin: { host: row.host, session: row.session, seq: row.seq, inherited: Boolean(row.inherited) },
  }
}

function revision(row: RevisionRow | undefined) {
  if (!row) return null
  return { revisionId: row.id, parentRevisionId: row.parent, sessionId: row.session, created: row.created, draft: JSON.parse(row.body) as Draft }
}

function handoff(row: HandoffRow | undefined) {
  if (!row) return null
  return {
    handoffId: row.id, revisionId: row.revision, hostStoreId: row.host, sourceSessionId: row.session,
    archivedThroughSeqExclusive: row.end_seq, evidenceIds: JSON.parse(row.evidence_ids) as string[], created: row.created,
  }
}

/**
 * Draft revisions are stored as canonical JSON, so a quote copied from the
 * logical draft text contains real newlines while the stored bytes contain
 * `\n` escapes. Accept the retrieved JSON bytes and each field value, so a
 * verified quote always corresponds to text recall_read can show.
 */
function draftCitationTexts(body: string): string[] {
  const texts = [body]
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const value of Object.values(parsed)) {
        if (typeof value === 'string') texts.push(value)
        else if (Array.isArray(value)) {
          for (const item of value) if (typeof item === 'string') texts.push(item)
        }
      }
    }
  } catch {
    // A malformed legacy body is still citable byte-for-byte.
  }
  return texts
}

function candidateSemanticRank(candidate: ExpandCandidate): number {
  return Math.min(...candidate.path.map(hop => relationTypeRank[hop.type]))
}

function compareExpandCandidates(left: ExpandCandidate, right: ExpandCandidate): number {
  // A conflict-terminated path must never shadow a non-conflict path to the same
  // node: the non-conflict path is the one that can continue to the next layer.
  if (left.conflict !== right.conflict) return left.conflict ? 1 : -1
  if (left.hop !== right.hop) return left.hop - right.hop
  const rank = candidateSemanticRank(left) - candidateSemanticRank(right)
  if (rank !== 0) return rank
  if (left.target !== right.target) return left.target < right.target ? -1 : 1
  const leftPath = left.path.map(hop => hop.relationId).join('\u0000')
  const rightPath = right.path.map(hop => hop.relationId).join('\u0000')
  return leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0
}

interface DispatchInput {
  task: string; role: string; model: string; fallbackModel?: string | null; parent?: string | null
}
interface DispatchRow {
  id: string; project: string; task: string; batch_id: string; role: string; model: string
  fallback_model: string | null; status: string; source: string; summary: string | null
  error: string | null; parent: string | null; created: string; updated: string
}

function validateDispatchInput(value: unknown, index: number): DispatchInput {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Dispatch ${index + 1} must be an object`)
  }
  const input = value as Record<string, unknown>
  const allowed = ['task', 'role', 'model', 'fallbackModel', 'parent']
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('Unknown dispatch field')
  return {
    task: identifier(input.task, 'dispatch task'),
    role: requiredText(input.role, 'dispatch role', 120),
    model: requiredText(input.model, 'dispatch model', 160),
    ...(input.fallbackModel === undefined || input.fallbackModel === null
      ? {} : { fallbackModel: requiredText(input.fallbackModel, 'fallback model', 160) }),
    ...(input.parent === undefined || input.parent === null
      ? {} : { parent: requiredText(input.parent, 'parent dispatch', 120) }),
  }
}

/**
 * Open an existing current-schema store without ever creating or migrating a
 * database. The schema, table and path-identity checks run on the same write
 * connection before any write pragma, so a delete/replace race cannot turn
 * into a fresh database or an upgrade.
 */
export class MemoryStore {
  readonly directory: string
  readonly database: DatabaseSync

  constructor(directory = defaultDirectory(), options: MemoryStoreOptions = {}) {
    if (!isAbsolute(directory)) throw new Error('SESSIONRECALL_DATA_DIR must be absolute')
    if (options.existingCurrent !== undefined) {
      this.openExistingCurrentStore(directory, options.existingCurrent)
      return
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.directory = realpathSync.native(directory)
    this.database = new DatabaseSync(join(this.directory, 'memory.sqlite'))
    try {
      this.database.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON')
      this.write(() => {
        const version = this.one<{ user_version: number }>('PRAGMA user_version')?.user_version
        if (version === schemaVersion) return
        if (version === 0 && !this.one("SELECT name FROM sqlite_master WHERE type='table' LIMIT 1")) {
          this.database.exec(schema)
          this.database.exec(`PRAGMA user_version=${schemaVersion}`)
          return
        }
        if (version === 1) {
          // Rebuild in one transaction so v1 resources keep their IDs, bodies and scopes.
          this.database.exec(`
            ALTER TABLE resources RENAME TO resources_v1;
            ${resourcesV2}
            INSERT INTO resources(id,project,task,label,body,created)
              SELECT id,project,task,label,body,created FROM resources_v1;
            DROP TABLE resources_v1;
            ${resourcesIndexesV2}
          `)
        }
        if (version === 1 || version === 2) {
          // v2 data is untouched; relations are additive and start empty.
          this.database.exec(relationsV3)
        }
        if (version === 1 || version === 2 || version === 3) {
          // v4 only adds the explicit semantic index; vectors start empty.
          this.database.exec(embeddingsV4)
        }
        if (version === 1 || version === 2 || version === 3 || version === 4 || version === 5) {
          if (version !== 5) this.database.exec(handoffAttemptsV5)
          this.database.exec(dispatchesV6)
          this.database.exec(`PRAGMA user_version=${schemaVersion}`)
          return
        }
        throw new Error(`Unsupported SessionRecall database version: ${version}`)
      })
      this.database.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
    } catch (error) {
      this.database.close()
      throw error
    }
  }

  static openExistingCurrent(databasePath: string, expectedIdentity?: StoreFileIdentity): MemoryStore {
    if (!isAbsolute(databasePath)) throw new Error('Existing SessionRecall database path must be absolute')
    if (basename(databasePath) !== 'memory.sqlite') {
      throw new Error('Existing SessionRecall database path must point at memory.sqlite')
    }
    if (!existsSync(databasePath)) throw new Error('SessionRecall database does not exist')
    return new MemoryStore(dirname(databasePath), {
      existingCurrent: {
        databasePath,
        ...(expectedIdentity === undefined ? {} : { expectedIdentity }),
      },
    })
  }

  private openExistingCurrentStore(
    directory: string,
    options: { databasePath: string; expectedIdentity?: StoreFileIdentity },
  ): void {
    if (!existsSync(directory) || !statSync(directory).isDirectory()) {
      throw new Error('SessionRecall store directory does not exist')
    }
    const directoryPath = realpathSync.native(directory)
    const selectedPath = realpathSync.native(options.databasePath)
    const file = join(directoryPath, 'memory.sqlite')
    if (selectedPath !== file) {
      throw new Error('Selected database path does not match the store directory')
    }
    if (!existsSync(file) || !statSync(file).isFile()) {
      throw new Error('SessionRecall database does not exist')
    }
    const before = storeFileIdentity(file)
    if (options.expectedIdentity !== undefined
      && (before.dev !== options.expectedIdentity.dev || before.ino !== options.expectedIdentity.ino)) {
      throw new Error('Selected database file was replaced since it was chosen; restart the management server')
    }
    this.directory = directoryPath
    this.database = new DatabaseSync(existingDatabaseUri(file))
    try {
      // Nothing below may write before these checks pass. mode=rw above cannot
      // have created the file, so an absent or swapped file fails here.
      const version = (this.database.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
      if (version !== schemaVersion) {
        throw new Error(
          `Existing-only opening accepts only the current schema v${schemaVersion}; this database is v${version}`)
      }
      assertCurrentSchemaTables(this.database)
      const main = (this.database.prepare('PRAGMA database_list').all() as { name: string; file: string | null }[])
        .find(row => row.name === 'main')
      if (main === undefined || main.file === null || realpathSync.native(main.file) !== file) {
        throw new Error('Selected database path identity does not match the opened SQLite file')
      }
      const after = storeFileIdentity(file)
      if (after.dev !== before.dev || after.ino !== before.ino) {
        throw new Error('Selected database file was replaced while it was being opened')
      }
      this.database.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON')
      this.database.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
    } catch (error) {
      this.database.close()
      throw error
    }
  }

  close(): void { this.database.close() }

  one<T>(query: string, ...parameters: SqlValue[]): T | undefined {
    return this.database.prepare(query).get(...parameters) as T | undefined
  }

  all<T>(query: string, ...parameters: SqlValue[]): T[] {
    return this.database.prepare(query).all(...parameters) as T[]
  }

  run(query: string, ...parameters: SqlValue[]): void {
    this.database.prepare(query).run(...parameters)
  }

  write<T>(action: () => T): T {
    return this.transaction('BEGIN IMMEDIATE', action)
  }

  private transaction<T>(begin: 'BEGIN' | 'BEGIN IMMEDIATE', action: () => T): T {
    this.database.exec(begin)
    try {
      const result = action()
      this.database.exec('COMMIT')
      return result
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }
  }

  registerProject(project: string, directory: string, relocate = false) {
    const id = identifier(project, 'project ID')
    if (!isAbsolute(directory)) throw new Error('Project root must be absolute')
    const root = realpathSync.native(directory)
    if (!statSync(root).isDirectory() || inside(root, this.directory)) {
      throw new Error('Project must be a directory and must not contain SessionRecall data')
    }
    return this.write(() => {
      const projects = this.all<Project>('SELECT * FROM projects')
      const same = projects.find(row => row.id === id)
      if (same && inside(same.root, root) && inside(root, same.root)) return { id, root: same.root }
      if ((same !== undefined) !== relocate || projects.some(row =>
        row.id !== id && (inside(row.root, root) || inside(root, row.root)))) {
        throw new Error('Project ID or physical root overlaps an existing registration')
      }
      if (relocate) this.run('UPDATE projects SET root=? WHERE id=?', root, id)
      else this.run('INSERT INTO projects(id, root) VALUES(?, ?)', id, root)
      return { id, root }
    })
  }

  projectForCwd(cwd: string): Project {
    if (!isAbsolute(cwd)) throw new Error('Session has no absolute workspace')
    const path = realpathSync.native(cwd)
    const matches = this.all<Project>('SELECT * FROM projects').filter(project => inside(project.root, path))
    if (matches.length !== 1 || inside(matches[0].root, this.directory)) {
      throw new Error('Session workspace has no unambiguous SessionRecall project registration')
    }
    return matches[0]
  }

  addTask(project: string, task: string): Task {
    const id = identifier(task, 'task ID')
    return this.write(() => {
      this.run('INSERT INTO tasks(project,id) VALUES(?,?) ON CONFLICT(project,id) DO NOTHING', project, id)
      return this.task(project, id)
    })
  }

  task(project: string, task: string): Task {
    const row = this.one<Task>('SELECT id,current_revision FROM tasks WHERE project=? AND id=?', project, task)
    if (!row) throw new Error('Unknown task in this project')
    return row
  }

  tasks(project: string): Task[] {
    return this.all<Task>('SELECT id,current_revision FROM tasks WHERE project=? ORDER BY id LIMIT 50', project)
  }

  getBinding(host: string, session: string): Binding | undefined {
    return this.one<Binding>('SELECT * FROM bindings WHERE host=? AND session=?', host, session)
  }

  bind(binding: Binding): Binding {
    return this.write(() => {
      this.task(binding.project, binding.task)
      this.run('INSERT INTO bindings VALUES(?,?,?,?) ON CONFLICT(host,session) DO NOTHING',
        binding.host, binding.session, binding.project, binding.task)
      const existing = this.getBinding(binding.host, binding.session)
      if (existing?.project !== binding.project || existing.task !== binding.task) {
        throw new Error('This Session is already bound to a different task')
      }
      return existing
    })
  }

  sessions(project: string, task: string): Binding[] {
    return this.all<Binding>('SELECT * FROM bindings WHERE project=? AND task=? ORDER BY rowid DESC', project, task)
  }

  receipt<T>(key: ReceiptKey): T | undefined {
    const { binding: scope, operation, requestId, input } = key
    identifier(requestId, 'request ID')
    const previous = this.one<{ digest: string; result: string }>(
      'SELECT digest,result FROM receipts WHERE project=? AND task=? AND operation=? AND request_id=?',
      scope.project, scope.task, operation, requestId)
    if (!previous) return undefined
    if (previous.digest !== sha256(canonical(input))) throw new Error('Request ID was already used with different input')
    return JSON.parse(previous.result) as T
  }

  private recordReceipt(key: ReceiptKey, result: unknown): void {
    const { binding: scope, operation, requestId, input } = key
    this.run('INSERT INTO receipts VALUES(?,?,?,?,?,?)',
      scope.project, scope.task, operation, requestId, sha256(canonical(input)), canonical(result))
  }

  private appendRevision(project: string, task: string | null, session: string | null, parent: string | null, draft: Draft) {
    const row = { id: randomUUID(), parent, session, created: now(), body: canonical(draft) }
    this.run('INSERT INTO revisions VALUES(?,?,?,?,?,?,?)', row.id, project, task, parent, session, row.created, row.body)
    if (task === null) this.run('UPDATE projects SET current_revision=? WHERE id=?', row.id, project)
    else this.run('UPDATE tasks SET current_revision=? WHERE project=? AND id=?', row.id, project, task)
    return revision(row)!
  }

  save(binding: Binding, expected: string | null, draft: Draft, key: ReceiptKey) {
    return this.write(() => {
      const previous = this.receipt<{ revisionId: string; parentRevisionId: string | null; created: string }>(key)
      if (previous) return previous
      const actual = this.task(binding.project, binding.task).current_revision
      if (actual !== expected) throw new Error(`Revision conflict; current revision is ${actual ?? 'empty'}`)
      const saved = this.appendRevision(binding.project, binding.task, binding.session, expected, draft)
      const receipt = { revisionId: saved.revisionId, parentRevisionId: expected, created: saved.created }
      this.recordReceipt(key, receipt)
      return receipt
    })
  }

  saveProject(project: string, expected: string | null, value: unknown) {
    const draft = validateDraft(value)
    return this.write(() => {
      const scope = this.one<Project>('SELECT * FROM projects WHERE id=?', project)
      if (!scope || scope.current_revision !== expected) throw new Error('Unknown project or project revision conflict')
      for (const id of draft.evidenceIds ?? []) {
        if (!this.one('SELECT id FROM resources WHERE id=? AND project=? AND task IS NULL', id, project)) {
          throw new Error('Project draft evidence must be an operator-registered project resource')
        }
      }
      return this.appendRevision(project, null, null, expected, draft)
    })
  }

  current(binding: Binding) {
    return this.transaction('BEGIN', () => {
      const task = this.task(binding.project, binding.task)
      const project = this.one<Project>('SELECT * FROM projects WHERE id=?', binding.project)!
      const lookup = (id: string | null) => id === null ? null : revision(this.one<RevisionRow>('SELECT * FROM revisions WHERE id=?', id))
      const last = handoff(this.one<HandoffRow>(
        'SELECT * FROM handoffs WHERE project=? AND task=? ORDER BY rowid DESC LIMIT 1', binding.project, binding.task))
      return {
        projectId: binding.project, taskId: binding.task, taskDraft: lookup(task.current_revision),
        projectDraft: lookup(project.current_revision), rules: this.rules(binding.project),
        lastHandoff: last, handoffIsStale: last !== null && last.revisionId !== task.current_revision,
      }
    })
  }

  watermark(host: string, session: string): number {
    return this.one<{ end_seq: number }>('SELECT end_seq FROM archive_watermarks WHERE host=? AND session=?', host, session)?.end_seq ?? 0
  }

  archiveDigest(host: string, session: string, seq: number): string | undefined {
    return this.one<{ digest: string }>('SELECT digest FROM events WHERE host=? AND session=? AND seq=?', host, session, seq)?.digest
  }

  commitHandoff(binding: Binding, expected: string, cut: number, records: Evidence[], ids: string[], key: ReceiptKey) {
    return this.write(() => {
      const previous = this.receipt<NonNullable<ReturnType<typeof handoff>>>(key)
      if (previous) {
        this.recordCompletedHandoff(binding, key.requestId, expected, cut, previous)
        return previous
      }
      const actual = this.task(binding.project, binding.task).current_revision
      if (actual !== expected) throw new Error(`Revision conflict; current revision is ${actual ?? 'empty'}`)
      const oldCut = this.watermark(binding.host, binding.session)
      if (oldCut > cut) throw new Error('The archive already advanced beyond this observation; retry the handoff')
      const time = now()
      for (const event of records) {
        const origin = event.origin
        if (!origin || origin.host !== binding.host || origin.session !== binding.session || origin.seq >= cut) {
          throw new Error('Archive event falls outside the handoff source or cutoff')
        }
        const digest = sha256(event.event)
        const existing = this.archiveDigest(binding.host, binding.session, origin.seq)
        if (existing !== undefined) {
          if (existing !== digest) throw new Error('Previously archived event changed')
          // A retried handoff may recover a previously unavailable spill original.
          if (event.original !== undefined) {
            this.run(
              'UPDATE events SET original=?,completeness=?,searchable=? WHERE id=? AND original IS NULL',
              event.original, event.completeness, event.searchable, event.id)
            this.reindexEvent(event.id)
          }
          continue
        }
        this.run('INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', event.id, origin.host, origin.session, origin.seq,
          event.type, time, Number(origin.inherited), event.event, digest, event.original ?? null, event.completeness, event.searchable)
        if (event.searchable !== '') this.run('INSERT INTO event_text(id,body) VALUES(?,?)', event.id, event.searchable)
      }
      const stats = this.one<{ count: number }>(
        'SELECT count(*) AS count FROM events WHERE host=? AND session=? AND seq>=0 AND seq<?', binding.host, binding.session, cut)
      if (stats?.count !== cut) throw new Error('Archived events do not cover the complete cutoff')
      for (const id of ids) {
        const evidence = this.evidence(binding, id)
        if (!evidence || evidence.derived || evidence.completeness === 'preview-only') {
          throw new Error(`Required evidence unavailable, derived, or incomplete: ${id}`)
        }
      }
      this.run(`INSERT INTO archive_watermarks VALUES(?,?,?)
        ON CONFLICT(host,session) DO UPDATE SET end_seq=excluded.end_seq`, binding.host, binding.session, cut)
      const row = { id: randomUUID(), project: binding.project, task: binding.task, revision: expected,
        host: binding.host, session: binding.session, end_seq: cut, evidence_ids: canonical(ids), created: time }
      this.run('INSERT INTO handoffs VALUES(?,?,?,?,?,?,?,?,?)', row.id, row.project, row.task, row.revision,
        row.host, row.session, row.end_seq, row.evidence_ids, row.created)
      const result = handoff(row)!
      this.recordReceipt(key, result)
      this.recordCompletedHandoff(binding, key.requestId, expected, cut, result)
      return result
    })
  }

  private recordCompletedHandoff(
    binding: Binding, requestId: string, expected: string, cut: number,
    result: NonNullable<ReturnType<typeof handoff>>,
  ): void {
    const time = now()
    this.run(`INSERT INTO handoff_attempts(
      project,task,request_id,expected_revision,revision,host,session,phase,status,cut,recoverable,
      error,handoff_id,updated
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(project,task,request_id) DO UPDATE SET
      expected_revision=excluded.expected_revision, revision=excluded.revision,
      host=excluded.host, session=excluded.session, phase='completed', status='completed',
      cut=excluded.cut, recoverable=0, error=NULL, handoff_id=excluded.handoff_id, updated=excluded.updated`,
    binding.project, binding.task, requestId, expected, result.handoffId, binding.host, binding.session,
    'completed', 'completed', cut, 0, null, result.handoffId, time)
  }

  /** Mark a handoff attempt as started; completed attempts are never overwritten. */
  beginHandoffAttempt(binding: Binding, requestId: string, expected: string, cut = 0): void {
    const request = identifier(requestId, 'request ID')
    const time = now()
    this.write(() => {
      this.run(`INSERT INTO handoff_attempts(
        project,task,request_id,expected_revision,revision,host,session,phase,status,cut,recoverable,
        error,handoff_id,updated
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(project,task,request_id) DO UPDATE SET
        expected_revision=excluded.expected_revision, host=excluded.host, session=excluded.session,
        phase='started', status='pending', cut=MAX(handoff_attempts.cut, excluded.cut),
        recoverable=1, error=NULL, updated=excluded.updated
      WHERE handoff_attempts.status <> 'completed'`,
      binding.project, binding.task, request, expected, null, binding.host, binding.session,
      'started', 'pending', cut, 1, null, null, time)
    })
  }

  /** Record a failed/aborted attempt without touching watermark, handoff or receipt. */
  recordHandoffFailure(
    binding: Binding, requestId: string, expected: string, cut: number, error: string, recoverable: boolean,
  ): void {
    const request = identifier(requestId, 'request ID')
    const message = requiredText(error, 'handoff error', 2000)
    if (!Number.isSafeInteger(cut) || cut < 0) throw new Error('handoff cutoff must be a non-negative integer')
    const time = now()
    this.write(() => {
      this.run(`INSERT INTO handoff_attempts(
        project,task,request_id,expected_revision,revision,host,session,phase,status,cut,recoverable,
        error,handoff_id,updated
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(project,task,request_id) DO UPDATE SET
        expected_revision=excluded.expected_revision, host=excluded.host, session=excluded.session,
        phase='failed', status='failed', cut=MAX(handoff_attempts.cut, excluded.cut),
        recoverable=excluded.recoverable, error=excluded.error, updated=excluded.updated
      WHERE handoff_attempts.status <> 'completed'`,
      binding.project, binding.task, request, expected, null, binding.host, binding.session,
      'failed', 'failed', cut, recoverable ? 1 : 0, message, null, time)
    })
  }

  handoffAttempt(binding: RelationScope, requestId: string) {
    return this.one<{
      request_id: string; expected_revision: string | null; revision: string | null; host: string; session: string
      phase: string; status: string; cut: number; recoverable: number; error: string | null
      handoff_id: string | null; updated: string
    }>('SELECT * FROM handoff_attempts WHERE project=? AND task=? AND request_id=?',
      binding.project, binding.task, requestId)
  }

  latestHandoffAttempt(binding: RelationScope) {
    return this.one<{
      request_id: string; expected_revision: string | null; revision: string | null; host: string; session: string
      phase: string; status: string; cut: number; recoverable: number; error: string | null
      handoff_id: string | null; updated: string
    }>('SELECT * FROM handoff_attempts WHERE project=? AND task=? ORDER BY updated DESC, rowid DESC LIMIT 1',
      binding.project, binding.task)
  }

  private reindexEvent(id: string) {
    this.run('DELETE FROM event_text WHERE id=?', id)
    this.run("INSERT INTO event_text(id,body) SELECT id,searchable FROM events WHERE id=? AND searchable<>''", id)
  }

  evidence(binding: Binding, id: string): Evidence | undefined {
    if (id.startsWith('resource:')) {
      const row = this.one<ResourceRow & { has_successor: number }>(
        `SELECT r.*, EXISTS(SELECT 1 FROM resources c WHERE c.parent=r.id) AS has_successor
           FROM resources r WHERE r.id=? AND r.project=? AND (r.task IS NULL OR r.task=?)`,
        id, binding.project, binding.task)
      return row && {
        id, type: 'resource', event: row.body, completeness: 'inline', searchable: row.label + '\n' + row.body,
        title: row.label, created: row.created, scope: row.task === null ? 'project' : 'task',
        parent: row.parent,
        state: row.withdrawn_at !== null ? 'withdrawn' as const : row.has_successor ? 'superseded' as const : 'active' as const,
        withdrawnAt: row.withdrawn_at, withdrawnBy: row.withdrawn_by,
        writer: row.writer ?? 'unknown', sourceSession: row.source_session,
        sourceEvidenceId: row.source_evidence_id, possibleDuplicateOf: row.possible_duplicate_of,
        legacy: row.writer === null,
      }
    }
    if (id.startsWith('revision:')) {
      const row = this.one<RevisionRow>('SELECT * FROM revisions WHERE id=? AND project=? AND (task IS NULL OR task=?)',
        id.slice('revision:'.length), binding.project, binding.task)
      return row && { id, type: 'draft/revision', event: row.body, completeness: 'inline', searchable: row.body }
    }
    const row = this.one<EvidenceRow>(`SELECT e.* FROM events e JOIN bindings b USING(host,session)
      WHERE e.id=? AND b.project=? AND b.task=?`, id, binding.project, binding.task)
    return row && readableTypes.has(row.type) ? decodeEvidence(row) : undefined
  }

  search(binding: Binding, query: string, limit: number, sessionId?: string, sourceType?: string, tutorialOnly = false) {
    const literal = query.toLowerCase()
    const inIndex = [...query].length >= 3
    if (tutorialOnly) return this.tutorialResources(binding, literal, limit)
    const types = eventTypesForSourceType(sourceType)
    const typeSql = types.length === 0 ? '' : ` AND e.type IN (${types.map(() => '?').join(',')})`
    const rank = `CASE e.type WHEN 'tool/result' THEN 1 WHEN 'tool/call' THEN 2
      WHEN 'assistant/message' THEN 3 WHEN 'user/message' THEN 3 ELSE 5 END`
    const archived = types.length === 0 ? [] : this.all<{
      id: string; type: string; searchable: string; completeness: Evidence['completeness']
    }>(
      inIndex
        ? `SELECT e.id,e.type,e.searchable,e.completeness FROM event_text JOIN events e ON e.id=event_text.id
             JOIN bindings b USING(host,session) WHERE event_text MATCH ? AND b.project=? AND b.task=?
             AND (? IS NULL OR e.session=?)${typeSql}
             ORDER BY ${rank},e.observed_at DESC,e.seq DESC LIMIT ?`
        : `SELECT e.id,e.type,e.searchable,e.completeness FROM events e JOIN bindings b USING(host,session)
             WHERE instr(lower(e.searchable),?)>0 AND b.project=? AND b.task=?
             AND (? IS NULL OR e.session=?)${typeSql}
             ORDER BY ${rank},e.observed_at DESC,e.seq DESC LIMIT ?`,
      inIndex ? '"' + query.replaceAll('"', '""') + '"' : literal, binding.project, binding.task,
      sessionId ?? null, sessionId ?? null, ...types, limit)
    if (sessionId !== undefined) return archived
    const resources = sourceType !== undefined && sourceType !== 'resource'
      ? [] : this.resourceHits(binding, literal, limit, false)
    const drafts = sourceType !== undefined && sourceType !== 'draft' ? [] : this.all<{ id: string; searchable: string }>(
      `SELECT 'revision:' || id AS id,body AS searchable FROM revisions
         WHERE project=? AND (task IS NULL OR task=?) AND instr(lower(body),?)>0 ORDER BY rowid DESC LIMIT ?`,
      binding.project, binding.task, literal, limit)
    return [
      ...archived,
      ...resources.map(row => ({ ...row, type: 'resource', completeness: 'inline' })),
      ...drafts.map(row => ({ ...row, type: 'draft/revision', completeness: 'inline' })),
    ]
  }

  /**
   * One resource query for both modes: identical scope, activity and
   * successor filters, with only the tutorial marker predicate toggled.
   */
  /**
   * Explicitly replace the semantic vectors for the given evidence IDs. All
   * rows are validated before the transaction; any invalid, cross-task,
   * withdrawn/superseded, derived, preview-only or tutorial evidence rejects
   * the whole batch. The caller supplies vectors for `evidence.searchable`.
   */
  indexSemantic(
    binding: Binding, evidenceIds: readonly string[], vectors: readonly number[][], signature: string,
  ) {
    const model = requiredText(signature, 'embedding signature', 240)
    if (!Array.isArray(evidenceIds) || evidenceIds.length === 0 || evidenceIds.length > 64) {
      throw new Error('Semantic indexing needs 1–64 evidence IDs')
    }
    if (!Array.isArray(vectors) || vectors.length !== evidenceIds.length) {
      throw new Error('Semantic indexing needs one vector per evidence ID')
    }
    const unique = [...new Set(evidenceIds)]
    if (unique.length !== evidenceIds.length) throw new Error('Semantic indexing IDs must be unique')
    const prepared = evidenceIds.map((id, index) => {
      const evidence = this.evidence(binding, id)
      if (!evidence || evidence.derived || evidence.completeness === 'preview-only') {
        throw new Error(`Semantic evidence is unavailable, derived, or preview-only: ${id}`)
      }
      if (evidence.type === 'resource') {
        if (evidence.scope !== 'task') throw new Error(`Semantic evidence is not task-scoped: ${id}`)
        if (evidence.state !== 'active') throw new Error(`Semantic evidence is ${evidence.state ?? 'unavailable'}: ${id}`)
        if (isTutorial(evidence.event)) throw new Error(`Semantic evidence is a tutorial: ${id}`)
      }
      const vector = validateVector(vectors[index], `embedding for ${id}`)
      return { id, vector, digest: sha256(evidence.searchable) }
    })
    const dimensions = prepared[0].vector.length
    if (prepared.some(entry => entry.vector.length !== dimensions)) {
      throw new Error('Semantic vectors must share the same dimensions')
    }
    return this.write(() => {
      const time = now()
      for (const entry of prepared) {
        this.run('DELETE FROM embeddings WHERE project=? AND task=? AND evidence_id=? AND signature=?',
          binding.project, binding.task, entry.id, model)
        this.run(`INSERT INTO embeddings(evidence_id,project,task,signature,dimensions,digest,vector,created)
          VALUES(?,?,?,?,?,?,?,?)`,
        entry.id, binding.project, binding.task, model, dimensions, entry.digest,
        vectorBlob(entry.vector), time)
      }
      return { signature: model, dimensions, indexed: prepared.length }
    })
  }

  /** Cosine search over the explicit index; stale or invalid rows are skipped. */
  semanticSearch(binding: Binding, queryVector: readonly number[], signature: string, limit: number) {
    const model = requiredText(signature, 'embedding signature', 240)
    const vector = validateVector(queryVector, 'query embedding')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      throw new Error('Semantic limit must be an integer between 1 and 50')
    }
    const rows = this.all<{
      evidence_id: string; dimensions: number; digest: string; vector: unknown
    }>(`SELECT evidence_id,dimensions,digest,vector FROM embeddings
         WHERE project=? AND task=? AND signature=? LIMIT 5000`,
    binding.project, binding.task, model)
    const hits: SemanticHit[] = []
    for (const row of rows) {
      if (row.dimensions !== vector.length) continue
      const evidence = this.evidence(binding, row.evidence_id)
      if (!evidence || evidence.derived || evidence.completeness === 'preview-only') continue
      if (evidence.type === 'resource') {
        if (evidence.scope !== 'task' || evidence.state !== 'active' || isTutorial(evidence.event)) continue
      }
      if (sha256(evidence.searchable) !== row.digest) continue
      let stored: number[]
      try {
        stored = vectorFromBlob(row.vector)
      } catch {
        continue
      }
      if (stored.length !== vector.length) continue
      const score = cosineSimilarity(vector, stored)
      if (score <= 0) continue
      hits.push({
        evidenceId: row.evidence_id, type: evidence.type, score,
        completeness: evidence.completeness, title: evidence.title ?? null,
      })
    }
    hits.sort((left, right) => right.score - left.score
      || (left.evidenceId < right.evidenceId ? -1 : left.evidenceId > right.evidenceId ? 1 : 0))
    return { signature: model, dimensions: vector.length, results: hits.slice(0, limit) }
  }

  private resourceHits(binding: Binding, literal: string, limit: number, tutorialOnly: boolean) {
    const tutorial = tutorialPredicate('r.body')
    return this.all<{ id: string; searchable: string }>(
      `SELECT r.id,r.label || char(10) || r.body AS searchable FROM resources r
         WHERE r.project=? AND (r.task IS NULL OR r.task=?) AND r.withdrawn_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM resources c WHERE c.parent=r.id)
           AND ${tutorialOnly ? '' : 'NOT '}${tutorial.sql}
           AND instr(lower(r.label || char(10) || r.body),?)>0
         ORDER BY r.rowid DESC LIMIT ?`,
      binding.project, binding.task, ...tutorial.parameters, literal, limit)
  }

  /** Active tutorial resources only, in the same task/project scope as search. */
  private tutorialResources(binding: Binding, literal: string, limit: number) {
    return this.resourceHits(binding, literal, limit, true)
      .map(row => ({ ...row, type: 'resource', completeness: 'inline' as const }))
  }

  addResource(
    project: string, task: string | null, label: string, body: string,
    metadata: { writer?: string; sourceSession?: string | null; sourceEvidenceId?: string | null } = {},
  ) {
    requiredText(label, 'resource label', 240)
    requiredText(body, 'resource body', 16 * 1024 * 1024)
    const writer = requiredText(metadata.writer ?? 'operator', 'resource writer', 240)
    const sourceSession = metadata.sourceSession == null ? null : requiredText(metadata.sourceSession, 'source session', 256)
    const sourceEvidenceId = metadata.sourceEvidenceId == null
      ? null : requiredText(metadata.sourceEvidenceId, 'source evidence ID', 1024)
    return this.write(() => this.insertResource(project, task, label, body, {
      parent: null, writer, sourceSession, sourceEvidenceId,
      possibleDuplicateOf: this.findDuplicate(project, task, body) ?? null,
    }))
  }

  saveResource(
    binding: Binding, label: string, body: string,
    options: { parent: string | null; sourceEvidenceId: string | null; writer?: string }, key: ReceiptKey,
  ): ResourceReceipt {
    const writer = options.writer === undefined ? 'agent' : requiredText(options.writer, 'resource writer', 240)
    return this.write(() => {
      const previous = this.receipt<ResourceReceipt>(key)
      if (previous) return previous
      if (options.parent !== null) {
        const parent = this.one<ResourceRow>(
          'SELECT * FROM resources WHERE id=? AND project=? AND task=?', options.parent, binding.project, binding.task)
        if (!parent) throw new Error('Parent resource is unavailable in this task')
        if (parent.withdrawn_at !== null) throw new Error('Parent resource is withdrawn')
        if (this.one('SELECT id FROM resources WHERE parent=?', options.parent)) {
          throw new Error('Resource already has a successor version')
        }
      }
      const saved = this.insertResource(binding.project, binding.task, label, body, {
        parent: options.parent, writer, sourceSession: binding.session,
        sourceEvidenceId: options.sourceEvidenceId,
        possibleDuplicateOf: this.findDuplicate(binding.project, binding.task, body) ?? null,
      })
      this.recordReceipt(key, saved)
      return saved
    })
  }

  withdrawResource(project: string, task: string | null, id: string, actor: string) {
    const withdrawnBy = requiredText(actor, 'operator', 240)
    return this.write(() => {
      const row = this.one<ResourceRow>('SELECT * FROM resources WHERE id=? AND project=?', id, project)
      if (!row || row.task !== task) throw new Error('Unknown resource in this project/task')
      if (row.withdrawn_at !== null) {
        return { evidenceId: id, withdrawnAt: row.withdrawn_at, withdrawnBy: row.withdrawn_by, alreadyWithdrawn: true }
      }
      const withdrawnAt = now()
      this.run('UPDATE resources SET withdrawn_at=?,withdrawn_by=? WHERE id=?', withdrawnAt, withdrawnBy, id)
      return { evidenceId: id, withdrawnAt, withdrawnBy, alreadyWithdrawn: false }
    })
  }

  /**
   * Insert a reviewed legacy batch as ordinary task Resources plus one receipt
   * in a single transaction. A retry of the same batch returns the original IDs
   * without inserting again, even if the source files are gone.
   */
  importLegacyResources(
    scope: RelationScope, items: readonly LegacyImportItem[], key: ReceiptKey, batchSha256: string,
  ) {
    if (items.length === 0) throw new Error('A legacy import needs at least one resource')
    return this.write(() => {
      const previous = this.receipt<{
        batchSha256: string; projectId: string; taskId: string
        resources: {
          resourceId: string; label: string; sourceSha256: string; segmentSha256: string
          startLine: number; endLine: number; eventStart: number | null; eventEnd: number | null
          sourceSession: string | null; duplicateOf: string | null; created: string
        }[]
      }>(key)
      if (previous) return { ...previous, alreadyImported: true }
      this.task(scope.project, scope.task)
      const resources = items.map(item => {
        const label = requiredText(item.label, 'resource label', 240)
        const body = requiredText(item.body, 'resource body', 16 * 1024 * 1024)
        const writer = requiredText(item.writer, 'resource writer', 240)
        const sourceSession = item.sourceSession === null
          ? null : requiredText(item.sourceSession, 'source session', 256)
        const sourceEvidenceId = requiredText(item.sourceEvidenceId, 'source evidence ID', 1024)
        const saved = this.insertResource(scope.project, scope.task, label, body, {
          parent: null, writer, sourceSession, sourceEvidenceId,
          possibleDuplicateOf: this.findDuplicate(scope.project, scope.task, body) ?? null,
        })
        return {
          resourceId: saved.evidenceId, label,
          sourceSha256: item.sourceSha256, segmentSha256: item.segmentSha256,
          startLine: item.startLine, endLine: item.endLine,
          eventStart: item.eventStart, eventEnd: item.eventEnd,
          sourceSession, duplicateOf: saved.possibleDuplicateOf, created: saved.created,
        }
      })
      const result = { batchSha256, projectId: scope.project, taskId: scope.task, resources }
      this.recordReceipt(key, result)
      return { ...result, alreadyImported: false }
    })
  }

  private insertResource(
    project: string, task: string | null, label: string, body: string, options: ResourceOptions,
  ): ResourceReceipt {
    validateTutorialBody(body)
    if (options.parent !== null) {
      const parent = this.one<{ body: string }>('SELECT body FROM resources WHERE id=?', options.parent)
      if (!parent) throw new Error('Parent resource is unavailable in this task')
      if (isTutorial(parent.body) !== isTutorial(body)) {
        throw new Error(
          'Tutorial marker must match the parent version; save a new tutorial resource instead of versioning an ordinary resource')
      }
    }
    const id = 'resource:' + randomUUID()
    const created = now()
    this.run(`INSERT INTO resources(
      id,project,task,label,body,created,parent,withdrawn_at,withdrawn_by,writer,source_session,
      source_evidence_id,possible_duplicate_of
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, project, task, label, body, created, options.parent, null, null, options.writer,
    options.sourceSession, options.sourceEvidenceId, options.possibleDuplicateOf)
    return {
      evidenceId: id, sha256: sha256(body), parent: options.parent, writer: options.writer,
      sourceSession: options.sourceSession, sourceEvidenceId: options.sourceEvidenceId,
      possibleDuplicateOf: options.possibleDuplicateOf, created,
    }
  }

  private findDuplicate(project: string, task: string | null, body: string): string | undefined {
    const normalized = normalizeResourceText(body)
    const scope = task === null ? 'r.task IS NULL' : 'r.task=?'
    const parameters = task === null ? [project] : [project, task]
    const candidates = this.all<{ id: string; body: string }>(
      `SELECT r.id,r.body FROM resources r
         WHERE r.project=? AND ${scope} AND r.withdrawn_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM resources c WHERE c.parent=r.id)
         ORDER BY r.rowid ASC`, ...parameters)
    return candidates.find(row => normalizeResourceText(row.body) === normalized)?.id
  }

  resources(binding: Binding, limit: number, offset: number, tutorialOnly = false) {
    const tutorial = tutorialPredicate('r.body')
    const active = `r.project=? AND (r.task IS NULL OR r.task=?) AND r.withdrawn_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM resources c WHERE c.parent=r.id)
      AND ${tutorialOnly ? '' : 'NOT '}${tutorial.sql}`
    const scope = [binding.project, binding.task, ...tutorial.parameters]
    const total = this.one<{ count: number }>(
      `SELECT count(*) AS count FROM resources r WHERE ${active}`, ...scope)?.count ?? 0
    const rows = this.all<{
      id: string; label: string; task: string | null; created: string; bytes: number
      parent: string | null; possible_duplicate_of: string | null
      writer: string | null; source_session: string | null
    }>(
      `SELECT r.id,r.label,r.task,r.created,length(CAST(r.body AS BLOB)) AS bytes,r.parent,
         r.possible_duplicate_of,r.writer,r.source_session FROM resources r
       WHERE ${active} ORDER BY r.created DESC,r.id DESC LIMIT ? OFFSET ?`,
      ...scope, limit, offset)
    return {
      items: rows.map(row => ({
        evidenceId: row.id, label: row.label, scope: row.task === null ? 'project' as const : 'task' as const,
        state: 'active' as const, bytes: row.bytes, created: row.created, parent: row.parent,
        possibleDuplicateOf: row.possible_duplicate_of, writer: row.writer ?? 'unknown',
        sourceSession: row.source_session, legacy: row.writer === null,
      })),
      offset, limit, total, next: offset + rows.length < total ? offset + rows.length : null,
    }
  }

  rules(project: string) {
    return this.all<{ scope: string; id: string; parent: string | null; body: string; digest: string; approved_at: string }>(
      `SELECT r.scope,r.id,r.parent,r.body,r.digest,r.approved_at FROM active_rules a
         JOIN rule_revisions r ON a.revision=r.id WHERE a.scope IN ('global',?) ORDER BY a.scope`, `project:${project}`)
  }

  propose(scope: string, expected: string | null, body: string, sourceSession: string | null) {
    if (scope !== 'global' && (!scope.startsWith('project:') || !this.one('SELECT id FROM projects WHERE id=?', scope.slice(8)))) {
      throw new Error('Unknown rule scope')
    }
    requiredText(body, 'rule proposal', 3000)
    const id = randomUUID()
    const digest = sha256(body)
    this.run('INSERT INTO rule_proposals VALUES(?,?,?,?,?,?,?)', id, scope, expected, body, digest, sourceSession, now())
    return { proposalId: id, scope, expectedRevisionId: expected, sha256: digest }
  }

  approve(proposalId: string, digest: string, approver: string) {
    return this.write(() => {
      const proposal = this.one<{ id: string; scope: string; expected: string | null; body: string; digest: string }>(
        'SELECT * FROM rule_proposals WHERE id=?', proposalId)
      if (!proposal || proposal.digest !== digest || sha256(proposal.body) !== digest) throw new Error('Proposal ID or body digest does not match')
      const priorApproval = this.one<{ id: string }>('SELECT id FROM rule_revisions WHERE proposal=?', proposalId)
      if (priorApproval) return { revisionId: priorApproval.id, scope: proposal.scope }
      const active = this.one<{ revision: string }>('SELECT revision FROM active_rules WHERE scope=?', proposal.scope)?.revision ?? null
      if (active !== proposal.expected) throw new Error('Rule approval conflict; review the current rule and submit a new proposal')
      const id = randomUUID()
      this.run('INSERT INTO rule_revisions VALUES(?,?,?,?,?,?,?,?)',
        id, proposal.id, proposal.scope, active, digest, proposal.body, requiredText(approver, 'approver'), now())
      this.run('INSERT INTO active_rules VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision', proposal.scope, id)
      return { revisionId: id, scope: proposal.scope }
    })
  }

  /**
   * Rule audit history: every approved revision with its proposal, parent and
   * whether it is currently active. Bodies are returned so an operator can
   * review and explicitly roll back to a known digest.
   */
  ruleHistory(scope: string) {
    this.assertRuleScope(scope)
    return this.all<{
      id: string; scope: string; parent: string | null; body: string; digest: string
      approver: string; approved_at: string; proposed_at: string; expected: string | null; active: number
    }>(`SELECT r.id,r.scope,r.parent,r.body,r.digest,r.approver,r.approved_at,
          p.created AS proposed_at,p.expected,
          CASE WHEN a.revision=r.id THEN 1 ELSE 0 END AS active
        FROM rule_revisions r JOIN rule_proposals p ON p.id=r.proposal
        LEFT JOIN active_rules a ON a.scope=r.scope
        WHERE r.scope=? ORDER BY r.approved_at DESC,r.rowid DESC LIMIT 100`, scope)
  }

  ruleRevision(id: string) {
    return this.one<{
      id: string; scope: string; parent: string | null; body: string; digest: string
      approver: string; approved_at: string; proposal: string; expected: string | null
    }>(`SELECT r.id,r.scope,r.parent,r.body,r.digest,r.approver,r.approved_at,r.proposal,p.expected
         FROM rule_revisions r JOIN rule_proposals p ON p.id=r.proposal WHERE r.id=?`, id)
  }

  /**
   * Explicit, audited rollback: copy an older revision body into a new approved
   * revision whose parent is the current active revision. The expected active
   * revision must match, so a concurrent approval cannot be overwritten.
   */
  rollbackRule(scope: string, revisionId: string, expectedActive: string | null, approver: string) {
    this.assertRuleScope(scope)
    const actor = requiredText(approver, 'approver', 240)
    return this.write(() => {
      const target = this.one<{ id: string; scope: string; body: string; digest: string }>(
        'SELECT id,scope,body,digest FROM rule_revisions WHERE id=? AND scope=?', revisionId, scope)
      if (!target) throw new Error('Unknown rule revision in this scope')
      if (sha256(target.body) !== target.digest) throw new Error('Rule revision digest does not match its body')
      const current = this.one<{ revision: string }>('SELECT revision FROM active_rules WHERE scope=?', scope)?.revision ?? null
      if (current === revisionId) {
        return { revisionId: current, scope, rolledBackTo: revisionId, previous: current, alreadyActive: true }
      }
      if (current !== expectedActive) {
        throw new Error(`Rule rollback conflict; current active revision is ${current ?? 'none'}`)
      }
      const proposalId = randomUUID()
      const revision = randomUUID()
      const digest = sha256(target.body)
      const time = now()
      this.run('INSERT INTO rule_proposals VALUES(?,?,?,?,?,?,?)',
        proposalId, scope, current, target.body, digest, null, time)
      this.run('INSERT INTO rule_revisions VALUES(?,?,?,?,?,?,?,?)',
        revision, proposalId, scope, current, digest, target.body, actor, time)
      this.run('INSERT INTO active_rules VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision',
        scope, revision)
      return { revisionId: revision, scope, rolledBackTo: revisionId, previous: current, alreadyActive: false }
    })
  }

  private assertRuleScope(scope: string): void {
    if (scope !== 'global' && (!scope.startsWith('project:') || !this.one('SELECT id FROM projects WHERE id=?', scope.slice(8)))) {
      throw new Error('Unknown rule scope')
    }
  }

  /**
   * Create one operator dispatch batch. Tasks must already exist in the
   * project; this records intent/role/model only and never starts an agent.
   * The dispatch_batches digest makes retries return the original batch.
   */
  createDispatches(project: string, requestId: string, items: readonly unknown[], actor: string) {
    identifier(project, 'project ID')
    if (!this.one('SELECT id FROM projects WHERE id=?', project)) throw new Error('Unknown project')
    const request = identifier(requestId, 'request ID')
    const source = requiredText(actor, 'dispatch source', 240)
    if (!Array.isArray(items) || items.length === 0 || items.length > 16) {
      throw new Error('A dispatch batch needs 1–16 items')
    }
    const prepared = items.map(validateDispatchInput)
    for (const item of prepared) this.task(project, item.task)
    const digest = sha256(canonical(prepared))
    return this.write(() => {
      const previous = this.one<{ digest: string; result: string }>(
        'SELECT digest,result FROM dispatch_batches WHERE project=? AND request_id=?', project, request)
      if (previous) {
        if (previous.digest !== digest) throw new Error('Request ID was already used with different dispatches')
        return { ...JSON.parse(previous.result), alreadyCreated: true }
      }
      const batchId = 'dispatch-batch:' + randomUUID()
      const time = now()
      const dispatches = prepared.map(item => {
        const id = 'dispatch:' + randomUUID()
        this.run(`INSERT INTO task_dispatches(
          id,project,task,batch_id,role,model,fallback_model,status,source,summary,error,parent,created,updated
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, project, item.task, batchId, item.role, item.model, item.fallbackModel ?? null,
        'queued', source, null, null, item.parent ?? null, time, time)
        return {
          dispatchId: id, task: item.task, role: item.role, model: item.model,
          fallbackModel: item.fallbackModel ?? null, status: 'queued', source, created: time,
        }
      })
      const result = { project, requestId: request, batchId, dispatches }
      this.run('INSERT INTO dispatch_batches(project,request_id,digest,result,created) VALUES(?,?,?,?,?)',
        project, request, digest, canonical(result), time)
      return { ...result, alreadyCreated: false }
    })
  }

  listDispatches(
    project: string,
    options: { task?: string; batchId?: string; status?: string; limit?: number; offset?: number } = {},
  ) {
    identifier(project, 'project ID')
    if (!this.one('SELECT id FROM projects WHERE id=?', project)) throw new Error('Unknown project')
    const limit = options.limit ?? 50
    const offset = options.offset ?? 0
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('limit must be 1–200')
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer')
    const clauses = ['project=?']
    const parameters: SqlValue[] = [project]
    if (options.task !== undefined) {
      this.task(project, options.task)
      clauses.push('task=?')
      parameters.push(options.task)
    }
    if (options.batchId !== undefined) {
      clauses.push('batch_id=?')
      parameters.push(requiredText(options.batchId, 'batch ID', 200))
    }
    if (options.status !== undefined && options.status !== 'all') {
      if (!['queued', 'running', 'completed', 'failed', 'cancelled'].includes(options.status)) {
        throw new Error('Dispatch status must be queued, running, completed, failed, cancelled, or all')
      }
      clauses.push('status=?')
      parameters.push(options.status)
    }
    const where = clauses.join(' AND ')
    const total = this.one<{ count: number }>(`SELECT count(*) AS count FROM task_dispatches WHERE ${where}`, ...parameters)?.count ?? 0
    const rows = this.all<DispatchRow>(
      `SELECT * FROM task_dispatches WHERE ${where} ORDER BY created DESC,rowid DESC LIMIT ? OFFSET ?`,
      ...parameters, limit, offset)
    const summaryRows = this.all<{ status: string; count: number }>(
      `SELECT status,count(*) AS count FROM task_dispatches WHERE ${where} GROUP BY status`, ...parameters)
    const summary: Record<string, number> = { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0 }
    for (const row of summaryRows) summary[row.status] = row.count
    return { items: rows, summary, offset, limit, total, next: offset + rows.length < total ? offset + rows.length : null }
  }

  updateDispatch(
    project: string, dispatchId: string, expectedStatus: string, status: string,
    summary: string | null = null, error: string | null = null,
  ) {
    const allowed: Record<string, readonly string[]> = {
      queued: ['running', 'failed', 'cancelled'],
      running: ['completed', 'failed', 'cancelled'],
      failed: ['queued', 'running', 'cancelled'],
      completed: [], cancelled: [],
    }
    const row = this.one<DispatchRow>('SELECT * FROM task_dispatches WHERE id=? AND project=?', dispatchId, project)
    if (!row) throw new Error('Unknown dispatch in this project')
    if (row.status === status) return { ...row, alreadyAtStatus: true }
    if (row.status !== expectedStatus) {
      throw new Error(`Invalid dispatch transition ${expectedStatus} → ${status}; current status is ${row.status}`)
    }
    if (!(allowed[row.status] ?? []).includes(status)) throw new Error(`Invalid dispatch transition ${expectedStatus} → ${status}`)
    const summaryText = summary === null ? null : requiredText(summary, 'dispatch summary', 1000)
    const errorText = error === null ? null : requiredText(error, 'dispatch error', 2000)
    return this.write(() => {
      const result = this.database.prepare(`UPDATE task_dispatches SET status=?,summary=?,error=?,updated=?
        WHERE id=? AND project=? AND status=?`).run(
        status, summaryText, errorText, now(), dispatchId, project, expectedStatus)
      if (Number(result.changes) !== 1) throw new Error('Dispatch status changed concurrently')
      return { ...this.one<DispatchRow>('SELECT * FROM task_dispatches WHERE id=?', dispatchId)!, alreadyAtStatus: false }
    })
  }

  switchDispatchModel(project: string, dispatchId: string, model: string, role?: string | null) {
    const row = this.one<DispatchRow>('SELECT * FROM task_dispatches WHERE id=? AND project=?', dispatchId, project)
    if (!row) throw new Error('Unknown dispatch in this project')
    if (row.status === 'completed' || row.status === 'cancelled') throw new Error('Completed or cancelled dispatch cannot switch model')
    return this.write(() => {
      this.run('UPDATE task_dispatches SET model=?,role=?,updated=? WHERE id=? AND project=?',
        requiredText(model, 'dispatch model', 160), role === undefined || role === null ? row.role : requiredText(role, 'dispatch role', 120),
        now(), dispatchId, project)
      return this.one<DispatchRow>('SELECT * FROM task_dispatches WHERE id=?', dispatchId)
    })
  }

  applyDispatchFallback(project: string, dispatchId: string) {
    const row = this.one<DispatchRow>('SELECT * FROM task_dispatches WHERE id=? AND project=?', dispatchId, project)
    if (!row) throw new Error('Unknown dispatch in this project')
    if (row.status !== 'failed') throw new Error('Fallback is only available for a failed dispatch')
    if (row.fallback_model === null) throw new Error('This dispatch has no fallback model')
    return this.write(() => {
      this.run(`UPDATE task_dispatches SET model=?,fallback_model=NULL,status='queued',error=NULL,updated=?
        WHERE id=? AND project=? AND status='failed'`, row.fallback_model, now(), dispatchId, project)
      return { ...this.one<DispatchRow>('SELECT * FROM task_dispatches WHERE id=?', dispatchId)!, usedFallback: true }
    })
  }

  /**
   * Resolve one relation endpoint inside the bound task. Project-shared
   * resources and resources of another task are deliberately unavailable:
   * visible in recall_read does not make them valid relation endpoints.
   */
  private relationEndpoint(scope: RelationScope, id: string): RelationEndpoint {
    if (id.startsWith('resource:')) {
      const row = this.one<ResourceRow & { has_successor: number }>(
        `SELECT r.*, EXISTS(SELECT 1 FROM resources c WHERE c.parent=r.id) AS has_successor
           FROM resources r WHERE r.id=? AND r.project=? AND r.task=?`, id, scope.project, scope.task)
      if (!row) {
        return { evidenceId: id, kind: 'resource', type: 'resource', title: null, available: false, reason: 'unavailable' }
      }
      const reason = row.withdrawn_at !== null ? 'withdrawn'
        : row.has_successor === 1 ? 'superseded'
          : isTutorial(row.body) ? 'tutorial' : null
      return {
        evidenceId: id, kind: 'resource', type: 'resource', title: row.label, texts: [row.body],
        available: reason === null, reason,
      }
    }
    if (id.startsWith('revision:')) {
      const row = this.one<RevisionRow>('SELECT * FROM revisions WHERE id=? AND project=? AND task=?',
        id.slice('revision:'.length), scope.project, scope.task)
      return row
        ? {
            evidenceId: id, kind: 'draft', type: 'draft/revision', title: null,
            texts: draftCitationTexts(row.body), available: true, reason: null,
          }
        : { evidenceId: id, kind: 'draft', type: 'draft/revision', title: null, available: false, reason: 'unavailable' }
    }
    const row = this.one<EvidenceRow>(`SELECT e.* FROM events e JOIN bindings b USING(host,session)
      WHERE e.id=? AND b.project=? AND b.task=?`, id, scope.project, scope.task)
    if (!row) {
      return { evidenceId: id, kind: 'unknown', type: 'unknown', title: null, available: false, reason: 'unavailable' }
    }
    // recall_read returns the external original when one exists, so the quote
    // must match those bytes instead of the inline preview.
    const originalUnavailable = row.completeness === 'external-original' && row.original === null
    const reason = !readableTypes.has(row.type) ? 'unreadable'
      : row.searchable === '' ? 'derived'
        : row.completeness === 'preview-only' ? 'preview-only'
          : originalUnavailable ? 'original-unavailable' : null
    const texts = row.original !== null ? [row.original] : [row.body]
    return {
      evidenceId: id, kind: 'event', type: row.type, title: null, texts,
      available: reason === null, reason,
    }
  }

  private requireRelationEvidence(scope: RelationScope, id: string, role: string): RelationEndpoint {
    const endpoint = this.relationEndpoint(scope, id)
    if (!endpoint.available || endpoint.texts === undefined) {
      throw new Error(`Relation ${role} is ${endpoint.reason ?? 'unavailable'}: ${id}`)
    }
    return endpoint
  }

  private checkRelationEvidence(scope: RelationScope, proposal: RelationProposal): void {
    this.requireRelationEvidence(scope, proposal.source, 'endpoint')
    this.requireRelationEvidence(scope, proposal.target, 'endpoint')
    for (const citation of proposal.citations) {
      const evidence = this.requireRelationEvidence(scope, citation.evidenceId, 'citation')
      if (!evidence.texts!.some(text => text.includes(citation.quote))) {
        throw new Error(`Relation citation quote was not found in the source text: ${citation.evidenceId}`)
      }
    }
  }

  private relationEndpointView(scope: RelationScope, id: string) {
    return this.relationEndpointMeta(scope, id)
  }

  /**
   * Metadata-only availability check. Expansion and listings must never pull a
   * resource body (up to 16 MiB) into JS: the tutorial marker is checked in SQL
   * and only the label is selected. Bodies are loaded for proposal/approval
   * citation verification, where the exact text is required.
   */
  private relationEndpointMeta(scope: RelationScope, id: string): RelationEndpoint {
    if (id.startsWith('resource:')) {
      const tutorial = tutorialPredicate('r.body')
      const row = this.one<{
        label: string; withdrawn_at: string | null; has_successor: number; tutorial: number
      }>(
        `SELECT r.label,r.withdrawn_at,
                EXISTS(SELECT 1 FROM resources c WHERE c.parent=r.id) AS has_successor,
                ${tutorial.sql} AS tutorial
           FROM resources r WHERE r.id=? AND r.project=? AND r.task=?`,
        ...tutorial.parameters, id, scope.project, scope.task)
      if (!row) {
        return { evidenceId: id, kind: 'resource', type: 'resource', title: null, available: false, reason: 'unavailable' }
      }
      const reason = row.withdrawn_at !== null ? 'withdrawn'
        : row.has_successor === 1 ? 'superseded'
          : row.tutorial === 1 ? 'tutorial' : null
      return {
        evidenceId: id, kind: 'resource', type: 'resource', title: row.label, available: reason === null, reason,
      }
    }
    if (id.startsWith('revision:')) {
      const row = this.one<{ id: string }>('SELECT id FROM revisions WHERE id=? AND project=? AND task=?',
        id.slice('revision:'.length), scope.project, scope.task)
      return row
        ? { evidenceId: id, kind: 'draft', type: 'draft/revision', title: null, available: true, reason: null }
        : { evidenceId: id, kind: 'draft', type: 'draft/revision', title: null, available: false, reason: 'unavailable' }
    }
    const row = this.one<{
      type: string; searchable: string; completeness: Evidence['completeness']; has_original: number
    }>(`SELECT e.type,e.searchable,e.completeness,(e.original IS NOT NULL) AS has_original
         FROM events e JOIN bindings b USING(host,session)
        WHERE e.id=? AND b.project=? AND b.task=?`, id, scope.project, scope.task)
    if (!row) {
      return { evidenceId: id, kind: 'unknown', type: 'unknown', title: null, available: false, reason: 'unavailable' }
    }
    const reason = !readableTypes.has(row.type) ? 'unreadable'
      : row.searchable === '' ? 'derived'
        : row.completeness === 'preview-only' ? 'preview-only'
          : row.completeness === 'external-original' && row.has_original === 0 ? 'original-unavailable' : null
    return {
      evidenceId: id, kind: 'event', type: row.type, title: null, available: reason === null, reason,
    }
  }

  private relationView(scope: RelationScope, row: RelationRow) {
    return {
      relationId: row.id, batchId: row.batch_id, type: row.type,
      source: this.relationEndpointView(scope, row.source_id),
      target: this.relationEndpointView(scope, row.target_id),
      reason: row.reason, citations: JSON.parse(row.citations) as RelationCitation[],
      status: row.status, summary: row.summary,
      proposer: row.proposer, sourceSession: row.source_session, created: row.created,
      approver: row.approver, approvedAt: row.approved_at,
      rejectedBy: row.rejected_by, rejectedAt: row.rejected_at, rejectReason: row.reject_reason,
      withdrawnBy: row.withdrawn_by, withdrawnAt: row.withdrawn_at,
    }
  }

  private relationTargets(scope: RelationScope, target: RelationTarget): RelationRow[] {
    if (target.batchId !== undefined) {
      const batchId = requiredText(target.batchId, 'batch ID', 200)
      const rows = this.all<RelationRow>(
        'SELECT * FROM relations WHERE project=? AND task=? AND batch_id=? ORDER BY rowid',
        scope.project, scope.task, batchId)
      if (rows.length === 0) throw new Error('No relations match that batch in this task')
      return rows
    }
    if (!Array.isArray(target.ids) || target.ids.length === 0) {
      throw new Error('Expected a batch ID or a relation ID list')
    }
    if (target.ids.length > relationLimits.targetsPerAction) {
      throw new Error(`At most ${relationLimits.targetsPerAction} relations can be changed at once`)
    }
    return [...new Set(target.ids.map(id => requiredText(id, 'relation ID', 200)))].map(id => {
      const row = this.one<RelationRow>(
        'SELECT * FROM relations WHERE id=? AND project=? AND task=?', id, scope.project, scope.task)
      if (!row) throw new Error(`Unknown relation in this project/task: ${id}`)
      return row
    })
  }

  private relationChangeRows(scope: RelationScope, rows: RelationRow[]) {
    const batches = [...new Set(rows.map(row => row.batch_id))]
    const batch = this.all<{ id: string; summary: string }>(
      `SELECT id,summary FROM relations WHERE project=? AND task=? AND batch_id IN (${batches.map(() => '?').join(',')})`,
      scope.project, scope.task, ...batches)
    return {
      relations: rows.map(row => this.relationView(scope, row)),
      batchId: batches.length === 1 ? batches[0] : null,
      batchSummary: relationBatchSummary(batch.map(row => ({ relationId: row.id, summary: row.summary }))),
    }
  }

  /**
   * Persist a small batch of AI proposals. Zero proposals is valid. An active
   * or pending duplicate returns the existing row instead of creating an edge,
   * and the request receipt makes a retry return the original response.
   */
  proposeRelations(
    scope: RelationScope, requestId: string, proposals: readonly unknown[],
    options: { proposer: string; sourceSession?: string | null },
  ) {
    this.task(scope.project, scope.task)
    const request = identifier(requestId, 'request ID')
    const proposer = requiredText(options.proposer, 'proposer', 240)
    const sourceSession = options.sourceSession == null
      ? null : requiredText(options.sourceSession, 'source session', 256)
    if (!Array.isArray(proposals) || proposals.length > relationLimits.proposalsPerRequest) {
      throw new Error(`Expected at most ${relationLimits.proposalsPerRequest} relation proposals`)
    }
    const prepared = proposals.map(validateRelationProposal)
    const key: ReceiptKey = {
      binding: scope, operation: 'relation-propose', requestId: request, input: { proposals: prepared },
    }
    return this.write(() => {
      const previous = this.receipt<{
        batchId: string | null
        relations: {
          relationId: string; batchId: string; status: RelationStatus
          duplicate: boolean; previouslyRejected: boolean
        }[]
      }>(key)
      if (previous) return previous
      const batchId = prepared.length === 0 ? null : 'batch:' + randomUUID()
      const relations: {
        relationId: string; batchId: string; status: RelationStatus
        duplicate: boolean; previouslyRejected: boolean
      }[] = []
      for (const proposal of prepared) {
        const summary = relationSummary({ project: scope.project, task: scope.task, ...proposal })
        const existing = this.one<RelationRow>(
          `SELECT * FROM relations WHERE project=? AND task=? AND type=? AND source_id=? AND target_id=?
             AND status IN ('pending','active')`,
          scope.project, scope.task, proposal.type, proposal.source, proposal.target)
        if (existing) {
          relations.push({
            relationId: existing.id, batchId: existing.batch_id, status: existing.status,
            duplicate: true, previouslyRejected: false,
          })
          continue
        }
        // An exact rejected decision is reused instead of re-entering the queue.
        const rejected = this.one<RelationRow>(
          `SELECT * FROM relations WHERE project=? AND task=? AND type=? AND source_id=? AND target_id=?
             AND summary=? AND status='rejected' ORDER BY rowid DESC LIMIT 1`,
          scope.project, scope.task, proposal.type, proposal.source, proposal.target, summary)
        if (rejected) {
          relations.push({
            relationId: rejected.id, batchId: rejected.batch_id, status: 'rejected',
            duplicate: true, previouslyRejected: true,
          })
          continue
        }
        this.checkRelationEvidence(scope, proposal)
        const id = 'relation:' + randomUUID()
        this.run(`INSERT INTO relations(
          id,batch_id,project,task,type,source_id,target_id,reason,citations,summary,status,
          proposer,source_session,created
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, batchId!, scope.project, scope.task, proposal.type, proposal.source, proposal.target,
        proposal.reason, canonical(proposal.citations), summary,
        'pending', proposer, sourceSession, now())
        relations.push({
          relationId: id, batchId: batchId!, status: 'pending', duplicate: false, previouslyRejected: false,
        })
      }
      const result = {
        batchId: relations.some(relation => !relation.duplicate) ? batchId : null,
        relations,
      }
      this.recordReceipt(key, result)
      return result
    })
  }

  /** Pending proposals for operator review, newest first, with their quotes. */
  relations(
    scope: RelationScope,
    options: { status?: RelationStatus | 'all'; batchId?: string; limit?: number; offset?: number } = {},
  ) {
    this.task(scope.project, scope.task)
    const status = options.status ?? 'pending'
    if (status !== 'all' && !(relationStatuses as readonly string[]).includes(status)) {
      throw new Error(`Relation status must be one of: ${[...relationStatuses, 'all'].join(', ')}`)
    }
    const limit = options.limit ?? 50
    const offset = options.offset ?? 0
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new Error('limit must be an integer between 1 and 200')
    }
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer')
    const clauses = ['project=?', 'task=?']
    const parameters: SqlValue[] = [scope.project, scope.task]
    if (status !== 'all') {
      clauses.push('status=?')
      parameters.push(status)
    }
    const batchId = options.batchId === undefined ? null : requiredText(options.batchId, 'batch ID', 200)
    if (batchId !== null) {
      clauses.push('batch_id=?')
      parameters.push(batchId)
    }
    const where = clauses.join(' AND ')
    const total = this.one<{ count: number }>(
      `SELECT count(*) AS count FROM relations WHERE ${where}`, ...parameters)?.count ?? 0
    const rows = this.all<RelationRow>(
      `SELECT * FROM relations WHERE ${where} ORDER BY created DESC, rowid DESC LIMIT ? OFFSET ?`,
      ...parameters, limit, offset)
    return {
      items: rows.map(row => this.relationView(scope, row)),
      offset, limit, total, next: offset + rows.length < total ? offset + rows.length : null,
      batchId,
      batchSummary: batchId === null ? null : this.batchSummary(scope, batchId),
    }
  }

  private batchSummary(scope: RelationScope, batchId: string): string | null {
    const rows = this.all<{ id: string; summary: string }>(
      'SELECT id,summary FROM relations WHERE project=? AND task=? AND batch_id=?',
      scope.project, scope.task, batchId)
    return rows.length === 0 ? null
      : relationBatchSummary(rows.map(row => ({ relationId: row.id, summary: row.summary })))
  }

  /** Active approved edges touching one node, deterministic and capped for inspection. */
  private relationEdges(scope: RelationScope, node: string, types: readonly RelationType[], fetch: number) {
    const placeholders = types.map(() => '?').join(',')
    return this.all<RelationRow>(
      `SELECT * FROM relations
        WHERE project=? AND task=? AND status='active' AND type IN (${placeholders})
          AND (source_id=? OR target_id=?)
        ORDER BY CASE type
          WHEN 'implements' THEN 0 WHEN 'derived_from' THEN 1
          WHEN 'contradicts' THEN 2 ELSE 3 END, id
        LIMIT ?`,
      scope.project, scope.task, ...types, node, node, fetch)
  }

  /**
   * One legal traversal from `node`. Both endpoints and every supporting
   * citation must still be valid in this task; otherwise the edge drops out
   * instead of becoming a transit through stale evidence.
   */
  private expandCandidate(
    scope: RelationScope, node: string, edge: RelationRow, hop: number, parent: readonly RelationHop[],
  ): ExpandCandidate | null {
    const forward = edge.source_id === node
    const target = forward ? edge.target_id : edge.source_id
    const destination = this.relationEndpointMeta(scope, target)
    if (!destination.available) return null
    const citations = JSON.parse(edge.citations) as RelationCitation[]
    for (const citation of citations) {
      if (!this.relationEndpointMeta(scope, citation.evidenceId).available) return null
    }
    const direction = forward ? 'forward' as const : 'reverse' as const
    // Refs stay bounded: proposals carry 1–3 citations and import enforces it.
    const refs = citations.slice(0, relationLimits.citationsPerRelation)
      .map(citation => ({ evidenceId: citation.evidenceId, quote: citation.quote }))
    return {
      target, type: destination.type, title: destination.title, hop,
      conflict: edge.type === 'contradicts',
      path: [...parent, {
        relationId: edge.id, type: edge.type, direction, reason: edge.reason, evidenceId: target, refs,
      }],
    }
  }

  /**
   * Bounded breadth-first expansion over approved edges of one task.
   *
   * A legal start with no neighbours returns an empty list; an unavailable or
   * foreign start reports the same "unavailable" error regardless of cause.
   * Conflict edges are returned as terminal hints and never traversed. The
   * response is trimmed by whole candidates to stay inside 8 KiB of UTF-8 JSON.
   */
  expand(
    scope: RelationScope, seed: string,
    options: { maxDepth?: number; limit?: number; relationTypes?: readonly RelationType[] } = {},
  ) {
    this.task(scope.project, scope.task)
    const seedId = requiredText(seed, 'evidence ID', 1024)
    const maxDepth = options.maxDepth ?? expandLimits.defaultDepth
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > expandLimits.maxDepth) {
      throw new Error(`maxDepth must be an integer between 1 and ${expandLimits.maxDepth}`)
    }
    const limit = options.limit ?? expandLimits.defaultLimit
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > expandLimits.maxLimit) {
      throw new Error(`limit must be an integer between 1 and ${expandLimits.maxLimit}`)
    }
    let types: RelationType[]
    if (options.relationTypes === undefined) {
      types = [...relationTypes]
    } else {
      if (!Array.isArray(options.relationTypes) || options.relationTypes.length === 0
          || options.relationTypes.length > relationTypes.length) {
        throw new Error(`relationTypes must contain 1–${relationTypes.length} relation types`)
      }
      for (const type of options.relationTypes) {
        if (!(relationTypes as readonly string[]).includes(type)) {
          throw new Error(`Relation type must be one of: ${relationTypes.join(', ')}`)
        }
      }
      types = [...new Set(options.relationTypes)]
    }
    return this.transaction('BEGIN', () => {
      const seedEvidence = this.relationEndpointMeta(scope, seedId)
      if (!seedEvidence.available) throw new Error('Start evidence is unavailable in this task')
      const results: ExpandCandidate[] = []
      const paths = new Map<string, RelationHop[]>([[seedId, []]])
      const visited = new Set([seedId])
      let frontier = [seedId]
      let inspected = 0
      let exploredDepth = 0
      let truncated = false
      let truncationReason: 'limit' | 'edge-budget' | undefined
      const mark = (reason: 'limit' | 'edge-budget') => {
        truncated = true
        if (truncationReason !== 'edge-budget') truncationReason = reason
      }
      for (let hop = 1; hop <= maxDepth && results.length < limit; hop++) {
        const candidates = new Map<string, ExpandCandidate>()
        let exhausted = false
        for (const node of frontier) {
          const edges = this.relationEdges(scope, node, types, expandLimits.edgesPerNode + 1)
          if (edges.length > expandLimits.edgesPerNode) mark('edge-budget')
          for (const edge of edges.slice(0, expandLimits.edgesPerNode)) {
            if (inspected >= expandLimits.maxEdges) {
              mark('edge-budget')
              exhausted = true
              break
            }
            inspected++
            const candidate = this.expandCandidate(scope, node, edge, hop, paths.get(node) ?? [])
            if (candidate === null || candidate.target === seedId || visited.has(candidate.target)) continue
            const previous = candidates.get(candidate.target)
            if (previous === undefined || compareExpandCandidates(candidate, previous) < 0) {
              candidates.set(candidate.target, candidate)
            }
          }
          if (exhausted) break
        }
        const ordered = [...candidates.values()].sort(compareExpandCandidates)
        const accepted: ExpandCandidate[] = []
        for (const candidate of ordered) {
          if (results.length >= limit) {
            mark('limit')
            break
          }
          results.push(candidate)
          accepted.push(candidate)
          visited.add(candidate.target)
          paths.set(candidate.target, candidate.path)
        }
        exploredDepth = hop
        if (exhausted) break
        frontier = accepted.filter(candidate => !candidate.conflict).map(candidate => candidate.target)
        if (frontier.length === 0) break
      }
      // Filling the limit exactly at one layer while a further allowed layer
      // still had expandable nodes means that layer was not explored.
      if (results.length >= limit && exploredDepth < maxDepth && frontier.length > 0) mark('limit')
      const response: Record<string, unknown> = {
        seed: seedId, maxDepth, limit, relationTypes: types,
        exploredDepth, inspectedEdges: inspected,
        results: results.map(candidate => ({
          evidenceId: candidate.target, type: candidate.type,
          ...candidate.title === null ? {} : { title: candidate.title },
          hop: candidate.hop, conflict: candidate.conflict, path: candidate.path,
        })),
        truncated,
        ...truncationReason === undefined ? {} : { truncationReason },
      }
      let dropped = 0
      const size = () => Buffer.byteLength(JSON.stringify(response))
      for (;;) {
        if (dropped > 0) response.dropped = dropped
        if (size() <= expandLimits.responseBytes || (response.results as unknown[]).length === 0) break
        ;(response.results as unknown[]).pop()
        dropped++
        response.truncated = true
        response.truncationReason = 'byte-budget'
      }
      if (dropped > 0) {
        response.dropped = dropped
        response.truncated = true
        response.truncationReason = 'byte-budget'
      }
      return response
    })
  }

  /**
   * Read exactly what an operator would approve: the selected rows, their
   * quotes and a digest that the approve/reject command must present back.
   */
  reviewRelations(scope: RelationScope, target: RelationTarget) {
    this.task(scope.project, scope.task)
    return this.transaction('BEGIN', () => {
      const rows = this.relationTargets(scope, target)
      const batches = [...new Set(rows.map(row => row.batch_id))]
      return {
        project: scope.project, task: scope.task,
        batchId: batches.length === 1 ? batches[0] : null,
        relationIds: rows.map(row => row.id),
        relations: rows.map(row => this.relationView(scope, row)),
        batchSummary: relationBatchSummary(rows.map(row => ({ relationId: row.id, summary: row.summary }))),
        reviewDigest: relationReviewDigest({
          project: scope.project, task: scope.task, target,
          rows: rows.map(row => ({ relationId: row.id, summary: row.summary })),
        }),
      }
    })
  }

  /**
   * Approve a batch or an explicit list atomically. Every row is revalidated
   * inside the write transaction: the review digest, the row summary, the
   * endpoints and the citation bytes must all still match. A withdrawn
   * endpoint, a replaced row or a changed quote stops the whole batch and
   * nothing becomes active.
   */
  approveRelations(
    scope: RelationScope, target: RelationTarget, options: { approver: string; reviewDigest: string },
  ) {
    const actor = requiredText(options.approver, 'approver', 240)
    const expected = requiredText(options.reviewDigest, 'review digest', 200)
    return this.write(() => {
      const rows = this.relationTargets(scope, target)
      const digest = relationReviewDigest({
        project: scope.project, task: scope.task, target,
        rows: rows.map(row => ({ relationId: row.id, summary: row.summary })),
      })
      if (digest !== expected) throw new Error('Relation review digest does not match; run relation-review again')
      if (rows.every(row => row.status === 'active')) {
        return { ...this.relationChangeRows(scope, rows), alreadyActive: true }
      }
      const blocked = rows.find(row => row.status !== 'pending')
      if (blocked) {
        throw new Error(`Relation ${blocked.id} is ${blocked.status}; only pending relations can be approved`)
      }
      for (const row of rows) {
        const proposal: RelationProposal = {
          source: row.source_id, target: row.target_id, type: row.type,
          reason: row.reason, citations: JSON.parse(row.citations) as RelationCitation[],
        }
        if (relationSummary({ project: scope.project, task: scope.task, ...proposal }) !== row.summary) {
          throw new Error(`Relation ${row.id} summary changed; re-propose it`)
        }
        this.checkRelationEvidence(scope, proposal)
      }
      const time = now()
      for (const row of rows) {
        this.run("UPDATE relations SET status='active',approver=?,approved_at=? WHERE id=?", actor, time, row.id)
      }
      return {
        ...this.relationChangeRows(scope, rows.map(row => ({
          ...row, status: 'active' as const, approver: actor, approved_at: time,
        }))),
        alreadyActive: false,
      }
    })
  }

  /**
   * Reject a batch or an explicit list. Stale candidates stay rejectable on
   * purpose: a decision must be recordable even after an endpoint changed.
   * The review digest still proves the operator reviewed these exact rows.
   */
  rejectRelations(
    scope: RelationScope, target: RelationTarget,
    options: { actor: string; reason?: string | null; reviewDigest: string },
  ) {
    const actor = requiredText(options.actor, 'operator', 240)
    const expected = requiredText(options.reviewDigest, 'review digest', 200)
    const reason = options.reason == null ? null : requiredText(options.reason, 'reject reason', 1000)
    return this.write(() => {
      const rows = this.relationTargets(scope, target)
      const digest = relationReviewDigest({
        project: scope.project, task: scope.task, target,
        rows: rows.map(row => ({ relationId: row.id, summary: row.summary })),
      })
      if (digest !== expected) throw new Error('Relation review digest does not match; run relation-review again')
      if (rows.every(row => row.status === 'rejected')) {
        return { ...this.relationChangeRows(scope, rows), alreadyRejected: true }
      }
      const blocked = rows.find(row => row.status !== 'pending')
      if (blocked) {
        throw new Error(`Relation ${blocked.id} is ${blocked.status}; only pending relations can be rejected`)
      }
      const time = now()
      for (const row of rows) {
        this.run("UPDATE relations SET status='rejected',rejected_by=?,rejected_at=?,reject_reason=? WHERE id=?",
          actor, time, reason, row.id)
      }
      return {
        ...this.relationChangeRows(scope, rows.map(row => ({
          ...row, status: 'rejected' as const, rejected_by: actor, rejected_at: time, reject_reason: reason,
        }))),
        alreadyRejected: false,
      }
    })
  }

  /** Withdraw an active relation; the row and its audit trail stay in place. */
  withdrawRelation(scope: RelationScope, relationId: string, actor: string) {
    const id = requiredText(relationId, 'relation ID', 200)
    const withdrawnBy = requiredText(actor, 'operator', 240)
    return this.write(() => {
      const row = this.one<RelationRow>(
        'SELECT * FROM relations WHERE id=? AND project=? AND task=?', id, scope.project, scope.task)
      if (!row) throw new Error('Unknown relation in this project/task')
      if (row.status === 'withdrawn') {
        return { relation: this.relationView(scope, row), alreadyWithdrawn: true }
      }
      if (row.status !== 'active') {
        throw new Error(`Relation is ${row.status}; only active relations can be withdrawn`)
      }
      const time = now()
      this.run("UPDATE relations SET status='withdrawn',withdrawn_by=?,withdrawn_at=? WHERE id=?",
        withdrawnBy, time, id)
      return {
        relation: this.relationView(scope, {
          ...row, status: 'withdrawn', withdrawn_by: withdrawnBy, withdrawn_at: time,
        }),
        alreadyWithdrawn: false,
      }
    })
  }
}
