import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { storeFileIdentity, type StoreFileIdentity } from '../storage/store.js'
import { schemaVersion } from '../storage/schema.js'
import { httpError } from './errors.js'

export const supportedSchemaVersions: readonly number[] = [1, 2, 3, 4, 5, 6]
export const storeFileName = 'memory.sqlite'

const baseTables = [
  'projects', 'tasks', 'bindings', 'revisions', 'archive_watermarks', 'events',
  'resources', 'handoffs', 'receipts', 'rule_proposals', 'rule_revisions', 'active_rules',
] as const
const tablesV3 = [...baseTables, 'relations']
const tablesV4 = [...tablesV3, 'embeddings']
const tablesV5 = [...tablesV4, 'handoff_attempts']
const tablesV6 = [...tablesV5, 'task_dispatches', 'dispatch_batches']

export function requiredTables(version: number): readonly string[] {
  if (version < 3) return baseTables
  if (version === 3) return tablesV3
  if (version === 4) return tablesV4
  if (version === 5) return tablesV5
  return tablesV6
}

/** The path must be given, must already exist, and is canonicalized with realpath. */
export function resolveDatabaseArgument(value: string | undefined): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('An explicit --database <path\\to\\memory.sqlite> is required; no default store is ever used')
  }
  const candidate = resolve(value)
  if (!existsSync(candidate)) throw new Error(`Database does not exist: ${candidate}`)
  const canonical = realpathSync.native(candidate)
  if (!statSync(canonical).isFile()) throw new Error(`Database path must be a regular file: ${canonical}`)
  if (basename(canonical) !== storeFileName) {
    throw new Error(`Database path must point at ${storeFileName}; got ${basename(canonical)}`)
  }
  return canonical
}

export interface DatabaseInfo {
  path: string
  directory: string
  schemaVersion: number
  sizeBytes: number
  walBytes: number
  shmPresent: boolean
}

type Row = Record<string, unknown>

export class ReadOnlyDatabase {
  readonly path: string
  readonly version: number
  readonly info: DatabaseInfo
  readonly tables: ReadonlySet<string>
  readonly identity: StoreFileIdentity
  private readonly database: DatabaseSync

  constructor(path: string) {
    if (!isAbsolute(path)) throw new Error('Database path must be absolute')
    this.path = path
    if (!existsSync(path)) throw new Error(`Database does not exist: ${path}`)
    if (!statSync(path).isFile()) throw new Error(`Database path must be a regular file: ${path}`)
    let database: DatabaseSync
    const before = storeFileIdentity(path)
    try {
      database = new DatabaseSync(path, { readOnly: true })
    } catch (error) {
      throw new Error(`Cannot open the database read-only: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.database = database
    try {
      this.database.exec('PRAGMA busy_timeout=2000')
      this.database.exec('PRAGMA query_only=ON')
      this.database.exec('PRAGMA trusted_schema=OFF')
      const version = Number((this.database.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
      if (!Number.isSafeInteger(version) || !supportedSchemaVersions.includes(version)) {
        throw new Error(`Unsupported SessionRecall schema version: ${version} (only v1–v${schemaVersion} are readable)`)
      }
      const tables = new Set(
        (this.database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
          .map(row => row.name))
      const missing = requiredTables(version).filter(table => !tables.has(table))
      if (missing.length > 0) {
        throw new Error(`Not a recognizable SessionRecall database; missing tables: ${missing.join(', ')}`)
      }
      const main = (this.database.prepare('PRAGMA database_list').all() as { name: string; file: string | null }[])
        .find(row => row.name === 'main')
      if (main === undefined || main.file === null || realpathSync.native(main.file) !== path) {
        throw new Error('Selected database path identity does not match the opened SQLite file')
      }
      this.version = version
      this.tables = tables
      const after = storeFileIdentity(path)
      if (after.dev !== before.dev || after.ino !== before.ino) {
        throw new Error('Selected database file was replaced while it was being opened')
      }
      this.identity = before
      this.info = {
        path,
        directory: dirname(path),
        schemaVersion: version,
        sizeBytes: statSync(path).size,
        walBytes: existsSync(path + '-wal') ? statSync(path + '-wal').size : 0,
        shmPresent: existsSync(path + '-shm'),
      }
    } catch (error) {
      this.database.close()
      if (error instanceof Error && /file is not a database|not a database|malformed|encrypted/iu.test(error.message)) {
        throw new Error(`Not a readable SQLite database: ${error.message}`)
      }
      throw error
    }
  }

  get readable(): boolean { return true }

  one<T = Row>(query: string, ...parameters: (string | number | null)[]): T | undefined {
    return this.database.prepare(query).get(...parameters) as T | undefined
  }

  all<T = Row>(query: string, ...parameters: (string | number | null)[]): T[] {
    return this.database.prepare(query).all(...parameters) as T[]
  }

  columns(table: string): Set<string> {
    return new Set((this.database.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as { name: string }[])
      .map(row => row.name))
  }

  close(): void {
    this.database.close()
  }
}

/**
 * PRAGMA table_info needs a literal table name. Only the management layer's
 * own constant table names reach this helper.
 */
function quoteIdentifier(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/u.test(name)) throw httpError(400, 'Invalid table name', 'invalid-table')
  return '"' + name + '"'
}