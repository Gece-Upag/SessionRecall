import { readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { MemoryStore } from './storage/store.js'
import { exportBackup, importBackup } from './storage/backup.js'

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
  export <backup.jsonl>
  import <backup.jsonl>`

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
const lengths: Record<string, number> = {
  'project-add': 2, 'project-move': 2, 'task-add': 2, 'project-save': 3, 'resource-add': 4,
  'resource-withdraw': 3, 'rule-propose': 3, 'rule-show': 1, 'rule-approve': 2, export: 1, import: 1,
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
    case 'export': return exportBackup(store, args[0])
    case 'import': return importBackup(store, args[0])
  }
}

if (!command || command === '-h' || command === '--help') {
  console.log(usage)
} else if (!Object.hasOwn(lengths, command) || lengths[command] !== args.length) {
  console.error(usage)
  process.exitCode = 1
} else {
  try {
    const store = new MemoryStore()
    try {
      console.log(JSON.stringify(execute(store), null, 2))
    } finally {
      store.close()
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
