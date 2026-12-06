import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { MemoryStore } from './storage/store.js'
import { exportBackup, importBackup } from './storage/backup.js'
import {
  LegacyReadStore, legacyBatchPayload, legacyImportOperation, legacyLimits, legacyReceiptDigest,
  parseLegacySelection, planLegacyBatch, validateLegacyBatch, verifyLegacyBatch, writeLegacyBatchFile,
} from './storage/legacy.js'
import { parseRelationTarget, type RelationStatus } from './storage/relations.js'
import { schemaVersion } from './storage/schema.js'

const usage = `SessionRecall local operator commands (set SESSIONRECALL_DATA_DIR to select storage)
  project-add <project-id> <absolute-workspace>
  project-move <project-id> <absolute-workspace>
  task-add <project-id> <task-id>
  project-save <project-id> <revision-id-or-> <draft.json>
  resource-add <project-id> <task-id-or-> <label> <utf8-file>
  resource-withdraw <project-id> <task-id-or-> <resource-id>
  rule-propose <global-or-project:ID> <revision-id-or-> <utf8-file>
  rule-show <proposal-id>
  rule-approve <proposal-id> <body-sha256>
  rule-history <global-or-project:ID>
  rule-revision <revision-id>
  rule-rollback <global-or-project:ID> <revision-id> <expected-active-or->
  relation-propose <project-id> <task-id> <proposal.json>
  relation-list <project-id> <task-id> [status-or-batch:<id>]
  relation-review <project-id> <task-id> <batch:<id>|id,id,...>
  relation-approve <project-id> <task-id> <batch:<id>|id,id,...> <review-digest>
  relation-reject <project-id> <task-id> <batch:<id>|id,id,...> <review-digest> [reason-or-]
  relation-withdraw <project-id> <task-id> <relation-id>
  handoff-status <project-id> <task-id>
  dispatch-create <project-id> <request-id> <dispatch.json>
  dispatch-list <project-id> [task-id-or--] [status-or-all]
  dispatch-update <project-id> <dispatch-id> <expected-status> <status> [summary-or--] [error-or--]
  dispatch-model <project-id> <dispatch-id> <model> [role-or--]
  dispatch-fallback <project-id> <dispatch-id>
  legacy-resource-plan <selection.json> <batch.json>
  legacy-resource-apply <batch.json>
  export <backup.jsonl>
  import <backup.jsonl>

relation-propose reads { "requestId": "...", "proposals": [...] } from the JSON file.
A proposal is { "source", "target", "type", "reason", "citations": [{ "evidenceId", "quote" }] }.
relation-review prints the reviewed rows, a review digest and ready-to-run approve/reject commands.
legacy-resource-* require an explicit absolute SESSIONRECALL_DATA_DIR and never use the default store.
legacy-resource-plan creates a new batch file exclusively; it never overwrites a selection, source or batch.`

const [command, ...args] = process.argv.slice(2)
const optional = (value: string) => value === '-' ? null : value
const read = (path: string) => {
  try {
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') throw new Error(`Source file does not exist: ${path}`)
    throw new Error(`Cannot read source file ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
const readJson = (path: string, maximum: number, name: string) => {
  let stats
  try {
    stats = statSync(path)
  } catch {
    throw new Error(`${name} does not exist: ${path}`)
  }
  if (!stats.isFile()) throw new Error(`${name} must be a regular file: ${path}`)
  if (stats.size > maximum) throw new Error(`${name} exceeds ${maximum} bytes`)
  try {
    return JSON.parse(read(path))
  } catch (error) {
    throw new Error(`Invalid ${name} JSON in ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Legacy commands must never fall back to the default (daily) store. */
function legacyDataDirectory(): string {
  const configured = process.env.SESSIONRECALL_DATA_DIR
  if (configured === undefined || configured.trim() === '') {
    throw new Error('Legacy import requires an explicit absolute SESSIONRECALL_DATA_DIR; the default store is never used')
  }
  if (!isAbsolute(configured)) throw new Error('SESSIONRECALL_DATA_DIR must be absolute')
  let resolved: string
  try {
    resolved = realpathSync.native(configured)
  } catch {
    throw new Error('SESSIONRECALL_DATA_DIR does not exist')
  }
  if (!statSync(resolved).isDirectory()) throw new Error('SESSIONRECALL_DATA_DIR must be a directory')
  return resolved
}

function canonicalPath(path: string): string {
  return existsSync(path) ? realpathSync.native(path).toLowerCase() : resolve(path).toLowerCase()
}

function planLegacyResources() {
  const directory = legacyDataDirectory()
  const selectionFile = resolve(args[0])
  const batchFile = resolve(args[1])
  const selection = parseLegacySelection(readJson(selectionFile, legacyLimits.selectionBytes, 'legacy selection'))
  const batchCanonical = canonicalPath(batchFile)
  if (canonicalPath(selectionFile) === batchCanonical) {
    throw new Error('Batch path must not overwrite the selection file')
  }
  for (const source of selection.sources) {
    if (existsSync(source.path) && canonicalPath(source.path) === batchCanonical) {
      throw new Error('Batch path must not overwrite a source export')
    }
  }
  if (existsSync(batchFile)) throw new Error('Batch file already exists; choose a new path')
  const readStore = new LegacyReadStore(directory)
  try {
    if (!readStore.project(selection.projectId)) throw new Error('Unknown project in the target store')
    if (!readStore.task(selection.projectId, selection.taskId)) throw new Error('Unknown task in the target store')
    const batch = planLegacyBatch(selection, {
      duplicate: body => readStore.duplicate(selection.projectId, selection.taskId, body),
    })
    writeLegacyBatchFile(batchFile, batch)
    return batch
  } finally {
    readStore.close()
  }
}

function applyLegacyResources() {
  const directory = legacyDataDirectory()
  const batchFile = resolve(args[0])
  const batch = validateLegacyBatch(readJson(batchFile, legacyLimits.batchBytes, 'legacy batch'))
  const scope = { project: batch.projectId, task: batch.taskId }
  const input = legacyBatchPayload(batch)
  const key = {
    binding: scope, operation: 'legacy-resource-import' as const,
    requestId: batch.batchSha256, input,
  }
  const readStore = new LegacyReadStore(directory)
  try {
    if (!readStore.project(scope.project)) throw new Error('Unknown project in the target store')
    if (!readStore.task(scope.project, scope.task)) throw new Error('Unknown task in the target store')
    const previous = readStore.receipt(scope.project, scope.task, legacyImportOperation, batch.batchSha256)
    if (previous) {
      if (previous.digest !== legacyReceiptDigest(batch)) {
        throw new Error('Stored batch receipt does not match this batch')
      }
      return { ...JSON.parse(previous.result), alreadyImported: true }
    }
    if (readStore.version !== schemaVersion) {
      throw new Error(`Legacy import requires schema v${schemaVersion}; this store is v${readStore.version}. `
        + 'Migrate that store explicitly under separate authorization before importing.')
    }
  } finally {
    readStore.close()
  }
  const items = verifyLegacyBatch(batch, userInfo().username)
  const store = new MemoryStore(directory)
  try {
    return store.importLegacyResources(scope, items, key, batch.batchSha256)
  } finally {
    store.close()
  }
}

const arity: Record<string, { minimum: number; maximum: number }> = {
  'project-add': { minimum: 2, maximum: 2 }, 'project-move': { minimum: 2, maximum: 2 },
  'task-add': { minimum: 2, maximum: 2 }, 'project-save': { minimum: 3, maximum: 3 },
  'resource-add': { minimum: 4, maximum: 4 }, 'resource-withdraw': { minimum: 3, maximum: 3 },
  'rule-propose': { minimum: 3, maximum: 3 }, 'rule-show': { minimum: 1, maximum: 1 },
  'rule-approve': { minimum: 2, maximum: 2 }, 'rule-history': { minimum: 1, maximum: 1 },
  'rule-revision': { minimum: 1, maximum: 1 }, 'rule-rollback': { minimum: 3, maximum: 3 }, 'relation-propose': { minimum: 3, maximum: 3 },
  'relation-list': { minimum: 2, maximum: 3 }, 'relation-review': { minimum: 3, maximum: 3 },
  'relation-approve': { minimum: 4, maximum: 4 }, 'relation-reject': { minimum: 4, maximum: 5 },
  'relation-withdraw': { minimum: 3, maximum: 3 }, 'handoff-status': { minimum: 2, maximum: 2 },
  'dispatch-create': { minimum: 3, maximum: 3 }, 'dispatch-list': { minimum: 1, maximum: 3 },
  'dispatch-update': { minimum: 4, maximum: 6 }, 'dispatch-model': { minimum: 3, maximum: 4 },
  'dispatch-fallback': { minimum: 2, maximum: 2 },
  'legacy-resource-plan': { minimum: 2, maximum: 2 }, 'legacy-resource-apply': { minimum: 1, maximum: 1 },
  export: { minimum: 1, maximum: 1 }, import: { minimum: 1, maximum: 1 },
}

function execute(store: MemoryStore) {
  switch (command) {
    case 'project-add': return store.registerProject(args[0], args[1])
    case 'project-move': return store.registerProject(args[0], args[1], true)
    case 'task-add': return store.addTask(args[0], args[1])
    case 'project-save': return store.saveProject(args[0], optional(args[1]), JSON.parse(read(args[2])))
    case 'resource-add': return store.addResource(args[0], optional(args[1]), args[2], read(args[3]), {
      writer: userInfo().username, sourceSession: null,
    })
    case 'resource-withdraw': return store.withdrawResource(args[0], optional(args[1]), args[2], userInfo().username)
    case 'rule-propose': return store.propose(args[0], optional(args[1]), read(args[2]), null)
    case 'rule-show': {
      const proposal = store.one('SELECT * FROM rule_proposals WHERE id=?', args[0])
      if (!proposal) throw new Error('Unknown proposal')
      return proposal
    }
    case 'rule-approve': return store.approve(args[0], args[1], userInfo().username)
    case 'rule-history': return store.ruleHistory(args[0])
    case 'rule-revision': {
      const revision = store.ruleRevision(args[0])
      if (!revision) throw new Error('Unknown rule revision')
      return revision
    }
    case 'rule-rollback':
      return store.rollbackRule(args[0], args[1], optional(args[2]), userInfo().username)
    case 'relation-propose': {
      const input = JSON.parse(read(args[2])) as { requestId?: unknown; proposals?: unknown }
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('Relation proposal file must contain an object')
      }
      if (!Array.isArray(input.proposals)) throw new Error('Relation proposal file needs a proposals array')
      if (typeof input.requestId !== 'string') throw new Error('Relation proposal file needs a requestId')
      return store.proposeRelations({ project: args[0], task: args[1] }, input.requestId, input.proposals, {
        proposer: 'operator:' + userInfo().username, sourceSession: null,
      })
    }
    case 'relation-list': {
      const filter = args[2] ?? 'pending'
      return store.relations({ project: args[0], task: args[1] },
        filter.startsWith('batch:')
          ? { batchId: filter, status: 'all' as const }
          : { status: filter as RelationStatus })
    }
    case 'relation-review': {
      const target = parseRelationTarget(args[2])
      const review = store.reviewRelations({ project: args[0], task: args[1] }, target)
      const targetText = target.batchId ?? (target.ids ?? []).join(',')
      const command = (action: string, suffix = '') =>
        `node "dist/admin.js" ${action} ${args[0]} ${args[1]} "${targetText}" ${review.reviewDigest}${suffix}`
      return {
        ...review, target: targetText,
        approveCommand: command('relation-approve'),
        rejectCommand: command('relation-reject', ' -'),
      }
    }
    case 'relation-approve':
      return store.approveRelations({ project: args[0], task: args[1] },
        parseRelationTarget(args[2]), { approver: userInfo().username, reviewDigest: args[3] })
    case 'relation-reject':
      return store.rejectRelations({ project: args[0], task: args[1] }, parseRelationTarget(args[2]), {
        actor: userInfo().username, reviewDigest: args[3],
        reason: args[4] === undefined ? null : optional(args[4]),
      })
    case 'relation-withdraw':
      return store.withdrawRelation({ project: args[0], task: args[1] }, args[2], userInfo().username)
    case 'handoff-status':
      return {
        project: args[0], task: args[1],
        latest: store.latestHandoffAttempt({ project: args[0], task: args[1] }) ?? null,
        note: 'Handoff attempts are durable phase/status records; the watermark and receipt remain the source of truth.',
      }
    case 'dispatch-create': {
      const input = readJson(args[2], 1024 * 1024, 'dispatch batch')
      if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Dispatch file must contain an object')
      if (!Array.isArray(input.items)) throw new Error('Dispatch file needs an items array')
      return store.createDispatches(args[0], args[1], input.items, userInfo().username)
    }
    case 'dispatch-list':
      return store.listDispatches(args[0], {
        ...(args[1] === undefined || args[1] === '-' ? {} : { task: args[1] }),
        ...(args[2] === undefined ? {} : { status: args[2] }),
      })
    case 'dispatch-update':
      return store.updateDispatch(args[0], args[1], args[2], args[3],
        args[4] === undefined ? null : optional(args[4]), args[5] === undefined ? null : optional(args[5]))
    case 'dispatch-model':
      return store.switchDispatchModel(args[0], args[1], args[2],
        args[3] === undefined ? null : optional(args[3]))
    case 'dispatch-fallback':
      return store.applyDispatchFallback(args[0], args[1])
    case 'export': return exportBackup(store, args[0])
    case 'import': return importBackup(store, args[0])
  }
}

const range = arity[command ?? '']
if (!command || command === '-h' || command === '--help') {
  console.log(usage)
} else if (range === undefined || args.length < range.minimum || args.length > range.maximum) {
  console.error(usage)
  process.exitCode = 1
} else {
  try {
    if (command === 'legacy-resource-plan') {
      console.log(JSON.stringify(planLegacyResources(), null, 2))
    } else if (command === 'legacy-resource-apply') {
      console.log(JSON.stringify(applyLegacyResources(), null, 2))
    } else {
      const store = new MemoryStore()
      try {
        console.log(JSON.stringify(execute(store), null, 2))
      } finally {
        store.close()
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}