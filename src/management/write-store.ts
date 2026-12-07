import { existsSync } from 'node:fs'
import { userInfo } from 'node:os'
import { resolve } from 'node:path'
import { identifier, requiredText, sha256 } from '../core/model.js'
import { schemaVersion } from '../storage/schema.js'
import { MemoryStore, storeFileIdentity, type StoreFileIdentity } from '../storage/store.js'
import { httpError, isHttpError } from './errors.js'

/** The actual local OS principal is recorded, matching the operator CLI's writer value. */
export function localManagementWriter(): string {
  return userInfo().username
}

const managementBinding = {
  host: 'management', session: 'management-web', project: '', task: '',
}

interface TargetConfirmation {
  database: string
  schemaVersion: number
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string): string =>
    process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value)
  return normalize(left) === normalize(right)
}

function checkedText(value: unknown, name: string, maximum: number): string {
  try {
    return requiredText(value, name, maximum)
  } catch (error) {
    throw httpError(400, error instanceof Error ? error.message : `Invalid ${name}`)
  }
}

function checkedIdentifier(value: unknown, name: string): string {
  try {
    return identifier(value, name)
  } catch (error) {
    throw httpError(400, error instanceof Error ? error.message : `Invalid ${name}`)
  }
}

/**
 * Stage-2 writes. Every mutation goes through an existing MemoryStore method;
 * this class only proves that the selected database is still the current
 * schema (v6) and that the operator confirmed the exact target first.
 */
export class ManagementWriter {
  readonly databasePath: string
  readonly expectedIdentity: StoreFileIdentity

  constructor(databasePath: string, expectedIdentity?: StoreFileIdentity) {
    if (!existsSync(databasePath)) throw httpError(404, `Database does not exist: ${databasePath}`)
    this.databasePath = databasePath
    this.expectedIdentity = expectedIdentity ?? storeFileIdentity(databasePath)
  }

  /** Refuse a replaced file before opening any connection to it. */
  private assertSelectedFile(): void {
    if (!existsSync(this.databasePath)) {
      throw httpError(409, 'The selected database disappeared; restart the management server', 'stale-database')
    }
    const current = storeFileIdentity(this.databasePath)
    if (current.dev !== this.expectedIdentity.dev || current.ino !== this.expectedIdentity.ino) {
      throw httpError(409, 'The selected database file was replaced since it was chosen; restart the management server',
        'stale-database')
    }
  }

  private confirm(target: unknown): void {
    this.assertSelectedFile()
    if (target === null || typeof target !== 'object' || Array.isArray(target)) {
      throw httpError(400, 'confirmTarget must be an object with the displayed database and schemaVersion')
    }
    const value = target as Record<string, unknown>
    if (typeof value.database !== 'string') throw httpError(400, 'confirmTarget.database must be the displayed database path')
    if (typeof value.schemaVersion !== 'number' || !Number.isSafeInteger(value.schemaVersion)) {
      throw httpError(400, 'confirmTarget.schemaVersion must be the displayed schema version')
    }
    if (!samePath(value.database, this.databasePath)) {
      throw httpError(409, 'Target confirmation does not match the selected database; reload the write page',
        'target-mismatch')
    }
    if (value.schemaVersion !== schemaVersion) {
      throw httpError(409, `Writes require schema v${schemaVersion}; the confirmed target reported v${value.schemaVersion}. `
        + 'The management UI never migrates or creates a database.', 'schema-write-refused')
    }
  }

  /**
   * Open the store only through the existing-current-only entry. The schema,
   * table and path-identity checks run on that write connection before any
   * mutation, so a preflight race can no longer reach the normal constructor.
   */
  private openStore(): MemoryStore {
    this.assertSelectedFile()
    try {
      return MemoryStore.openExistingCurrent(this.databasePath, this.expectedIdentity)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/replaced|does not exist|does not match|identity/iu.test(message)) {
        throw httpError(409, message, 'stale-database')
      }
      if (/Existing-only opening|requires schema v|missing current schema|missing current columns/iu.test(message)) {
        throw httpError(409, message, 'schema-write-refused')
      }
      throw httpError(409, message, 'database-open-refused')
    }
  }

  private mapError(error: unknown): never {
    if (isHttpError(error)) throw error
    const message = error instanceof Error ? error.message : String(error)
    if (/already has a successor version|is withdrawn|Revision conflict|Request ID was already used|conflict/iu.test(message)) {
      throw httpError(409, message, 'write-conflict')
    }
    if (/Unknown task|Unknown project|Unknown resource|unavailable in this task/iu.test(message)) {
      throw httpError(404, message, 'unknown-scope')
    }
    if (/must be non-empty|invalid|exceeds|at most|must not/iu.test(message)) {
      throw httpError(400, message, 'invalid-write')
    }
    throw httpError(400, message, 'write-failed')
  }

  private requireScope(store: MemoryStore, project: string, task: string): void {
    if (!store.one('SELECT id FROM projects WHERE id=?', identifier(project, 'project ID'))) {
      throw httpError(404, `Unknown project: ${project}`, 'unknown-project')
    }
    identifier(task, 'task ID')
    if (!store.one('SELECT id FROM tasks WHERE project=? AND id=?', project, task)) {
      throw httpError(404, `Unknown task: ${project}/${task}`, 'unknown-task')
    }
  }

  create(input: {
    project: string; task: string; label: string; body: string; confirmTarget: unknown
  }) {
    this.confirm(input.confirmTarget)
    const label = checkedText(input.label, 'resource label', 240)
    const body = checkedText(input.body, 'resource body', 16 * 1024 * 1024)
    const store = this.openStore()
    try {
      this.requireScope(store, input.project, input.task)
      const saved = store.addResource(input.project, input.task, label, body, {
        writer: localManagementWriter(), sourceSession: null,
      })
      return {
        evidenceId: saved.evidenceId, parent: saved.parent, sha256: saved.sha256, created: saved.created,
        writer: saved.writer, sourceSession: saved.sourceSession,
        possibleDuplicateOf: saved.possibleDuplicateOf,
        state: 'active', project: input.project, task: input.task,
        database: this.databasePath, schemaVersion,
      }
    } catch (error) {
      this.mapError(error)
    } finally {
      try { store.close() } catch { /* already closed */ }
    }
  }

  revise(input: {
    project: string; task: string; parentId: string; label: string; body: string
    parentSha256: string; requestId: string; confirmTarget: unknown
  }) {
    this.confirm(input.confirmTarget)
    const parentId = checkedText(input.parentId, 'parent resource ID', 1024)
    const label = checkedText(input.label, 'resource label', 240)
    const body = checkedText(input.body, 'resource body', 16 * 1024 * 1024)
    const requestId = checkedIdentifier(input.requestId, 'request ID')
    if (typeof input.parentSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(input.parentSha256)) {
      throw httpError(400, 'parentSha256 must be the lowercase SHA-256 shown for the parent resource')
    }
    const store = this.openStore()
    try {
      this.requireScope(store, input.project, input.task)
      const parent = store.one<{ id: string; body: string; withdrawn_at: string | null }>(
        'SELECT id,body,withdrawn_at FROM resources WHERE id=? AND project=? AND task=?',
        parentId, input.project, input.task)
      if (!parent) throw httpError(404, 'Parent resource is unavailable in this task', 'unknown-resource')
      if (parent.withdrawn_at !== null) throw httpError(409, 'Parent resource is withdrawn', 'write-conflict')
      if (sha256(parent.body) !== input.parentSha256) {
        throw httpError(409, 'Parent resource changed since it was shown; reload it before submitting a revision',
          'parent-conflict')
      }
      const binding = {
        ...managementBinding, project: input.project, task: input.task,
      }
      const saved = store.saveResource(binding, label, body, {
        parent: parentId, sourceEvidenceId: null, writer: localManagementWriter(),
      }, {
        binding: { project: input.project, task: input.task },
        operation: 'resource-save', requestId,
        input: { parent: parentId, label, body },
      })
      return {
        evidenceId: saved.evidenceId, parent: saved.parent, sha256: saved.sha256, created: saved.created,
        writer: saved.writer, sourceSession: saved.sourceSession,
        possibleDuplicateOf: saved.possibleDuplicateOf,
        state: 'active', project: input.project, task: input.task,
        database: this.databasePath, schemaVersion,
      }
    } catch (error) {
      this.mapError(error)
    } finally {
      try { store.close() } catch { /* already closed */ }
    }
  }

  withdraw(input: {
    project: string; task: string; id: string; confirmTarget: unknown
  }) {
    this.confirm(input.confirmTarget)
    const id = checkedText(input.id, 'resource ID', 1024)
    const store = this.openStore()
    try {
      this.requireScope(store, input.project, input.task)
      const row = store.one<{ id: string }>(
        'SELECT id FROM resources WHERE id=? AND project=? AND task=?', id, input.project, input.task)
      if (!row) throw httpError(404, 'Unknown resource in this project/task', 'unknown-resource')
      const result = store.withdrawResource(input.project, input.task, id, localManagementWriter())
      return {
        ...result, project: input.project, task: input.task,
        database: this.databasePath, schemaVersion,
      }
    } catch (error) {
      this.mapError(error)
    } finally {
      try { store.close() } catch { /* already closed */ }
    }
  }
}