import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  canonical, eventTypesForSourceType, identifier, normalizeResourceText, readableTypes, requiredText, sha256, validateDraft,
  type Binding, type Draft, type Evidence,
} from '../core/model.js'
import { isTutorial, tutorialPredicate, validateTutorialBody } from '../core/tutorial.js'
import { resourcesIndexesV2, resourcesV2, schema, schemaVersion } from './schema.js'

type SqlValue = string | number | null
type Task = { id: string; current_revision: string | null }
type Project = Task & { root: string }
type RevisionRow = { id: string; parent: string | null; session: string | null; created: string; body: string }
type EvidenceRow = {
  id: string; host: string; session: string; seq: number; type: string; inherited: number;
  body: string; original: string | null; completeness: Evidence['completeness']; searchable: string; digest: string
}
interface ReceiptKey {
  binding: Binding
  operation: 'save' | 'handoff' | 'resource-save'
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

export const defaultDirectory = () => process.env.SESSIONRECALL_DATA_DIR ?? join(homedir(), '.sessionrecall')
const now = () => new Date().toISOString()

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

export class MemoryStore {
  readonly directory: string
  readonly database: DatabaseSync

  constructor(directory = defaultDirectory()) {
    if (!isAbsolute(directory)) throw new Error('SESSIONRECALL_DATA_DIR must be absolute')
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
      if (previous) return previous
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
      return result
    })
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
    options: { parent: string | null; sourceEvidenceId: string | null }, key: ReceiptKey,
  ): ResourceReceipt {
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
        parent: options.parent, writer: 'agent', sourceSession: binding.session,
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
}
