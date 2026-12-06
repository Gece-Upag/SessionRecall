import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { canonical } from '../dist/core/model.js'
import { schema, schemaV1, schemaV2, schemaV3, schemaV4, schemaV5 } from '../dist/storage/schema.js'

const versions = [
  [1, schemaV1], [2, schemaV2], [3, schemaV3], [4, schemaV4], [5, schemaV5], [6, schema],
]

function makeDatabase(root, name, ddl, version) {
  const directory = join(root, name)
  mkdirSync(directory)
  const database = new DatabaseSync(join(directory, 'memory.sqlite'))
  database.exec(ddl)
  database.exec(`PRAGMA user_version=${version}`)
  return { directory, database }
}

test('viewer model opens schema v1-v6 and renders relation paths and pending state', t => {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-viewer-stage8-'))
  t.after(() => {
    const owned = realpathSync(root)
    assert.equal(dirname(owned), realpathSync(tmpdir()))
    rmSync(owned, { recursive: true, force: true })
  })
  const databases = []
  for (const [version, ddl] of versions) {
    const database = makeDatabase(root, `v${version}`, ddl, version)
    databases.push(join(database.directory, 'memory.sqlite'))
    if (version === 6) {
      database.database.prepare('INSERT INTO projects(id,root) VALUES(?,?)').run('p', join(root, 'project'))
      database.database.prepare('INSERT INTO tasks(project,id,current_revision) VALUES(?,?,?)').run('p', 't', null)
      database.database.prepare(`INSERT INTO relations(
        id,batch_id,project,task,type,source_id,target_id,reason,citations,summary,status,
        proposer,source_session,created
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'relation:viewer', 'batch:viewer', 'p', 't', 'related_to',
        'resource:source', 'resource:target', 'viewer reason',
        canonical([{ evidenceId: 'resource:source', quote: 'viewer quote' }]),
        'f'.repeat(64), 'pending', 'operator', null, '2026-01-01T00:00:00.000Z')
    }
    database.database.close()
  }
  const scriptPath = join(root, 'viewer-model.py')
  writeFileSync(scriptPath, String.raw`
import importlib.util
import json
import sys

spec = importlib.util.spec_from_file_location("viewer", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
model = module.ViewerModel(sys.argv[2])
result = {"version": model.schema_version, "total": 0, "items": [], "detail": None}
if model.schema_version >= 3:
    page = model.relations("p", None, 0, 50)
    result["total"] = page["total"]
    result["items"] = [{"id": row["id"], "status": row["status"], "type": row["type"],
                        "source": row["source_id"], "target": row["target_id"]} for row in page["items"]]
    if page["items"]:
        detail = model.relation_detail(page["items"][0]["id"])
        result["detail"] = {"status": detail["status"], "citations": detail["citations"]}
model.close()
print(json.dumps(result))
`)
  const viewer = join(process.cwd(), 'scripts', 'memory-viewer.py')
  for (let index = 0; index < databases.length; index++) {
    const result = spawnSync('python', [scriptPath, viewer, databases[index]], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const parsed = JSON.parse(result.stdout)
    assert.equal(parsed.version, index + 1)
    if (index === 5) {
      assert.equal(parsed.total, 1)
      assert.deepEqual(parsed.items[0], {
        id: 'relation:viewer', status: 'pending', type: 'related_to',
        source: 'resource:source', target: 'resource:target',
      })
      assert.equal(parsed.detail.status, 'pending')
      assert.match(parsed.detail.citations, /viewer quote/)
    }
  }
})