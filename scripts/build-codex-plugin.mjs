import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  marketplaceCatalog, marketplaceName, marketplacePath, mcpConfig, pluginManifest, pluginName,
} from '../codex-plugin/manifest.mjs'

/**
 * Offline build for a portable Codex marketplace.
 *
 * Emits one self-contained plugin directory. Node 24's built-in SQLite and
 * type stripping are the only tools; the build never touches dist/dsh-adapter
 * or any existing DSH file and never needs network access.
 */
const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const version = packageJson.version

const args = process.argv.slice(2)
let outputArgument
for (let index = 0; index < args.length; index++) {
  if (args[index] === '--out' && args[index + 1] !== undefined) outputArgument = args[++index]
}
if (args.includes('--help')) {
  console.log('Usage: node scripts/build-codex-plugin.mjs [--out <directory>]')
  process.exit(0)
}
const output = resolve(root, outputArgument ?? join('dist', 'codex-marketplace'))
if (output === root) throw new Error('Refusing to build over the repository root')

const pluginDirectory = join(output, 'plugins', pluginName)
const runtime = join(pluginDirectory, 'runtime')
// Never delete the output tree: a caller may point --out at an existing
// directory. Only the files this build owns are created or overwritten, so
// unrelated content and stale artifacts are left untouched.
await mkdir(runtime, { recursive: true })

const shared = ['core', 'storage']
for (const directory of shared) {
  for (const entry of await readdir(join(root, 'src', directory), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue
    const source = join(entry.parentPath, entry.name)
    const target = join(runtime, relative(join(root, 'src'), source).replace(/\.ts$/, '.js'))
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, stripTypeScriptTypes(await readFile(source, 'utf8')))
  }
}
await writeFile(
  join(runtime, 'admin.js'),
  stripTypeScriptTypes(await readFile(join(root, 'src', 'admin.ts'), 'utf8')))

for (const entry of await readdir(join(root, 'codex-plugin', 'adapter'), { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.ts')) continue
  const source = await readFile(join(root, 'codex-plugin', 'adapter', entry.name), 'utf8')
  const compiled = stripTypeScriptTypes(source)
    .replaceAll("'../../src/", "'./")
    .replaceAll('"../../src/', '"./')
    .replaceAll('__SESSIONRECALL_VERSION__', version.replaceAll('\\', '\\\\').replaceAll("'", "\\'"))
  await writeFile(join(runtime, entry.name.replace(/\.ts$/, '.js')), compiled)
}

await mkdir(join(pluginDirectory, '.codex-plugin'), { recursive: true })
await writeFile(join(pluginDirectory, '.codex-plugin', 'plugin.json'), JSON.stringify(pluginManifest(version), null, 2) + '\n')
await writeFile(join(pluginDirectory, '.mcp.json'), JSON.stringify(mcpConfig(version), null, 2) + '\n')
await mkdir(join(pluginDirectory, 'skills'), { recursive: true })
for (const entry of await readdir(join(root, 'codex-plugin', 'skills'), { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue
  const source = join(entry.parentPath, entry.name)
  const target = join(pluginDirectory, 'skills', relative(join(root, 'codex-plugin', 'skills'), source))
  await mkdir(dirname(target), { recursive: true })
  await copyFile(source, target)
}
await writeFile(join(pluginDirectory, 'admin.cmd'), '@node "%~dp0runtime\\admin.js" %*\r\n')

await mkdir(join(output, dirname(marketplacePath)), { recursive: true })
await writeFile(join(output, marketplacePath), JSON.stringify(marketplaceCatalog(), null, 2) + '\n')

for (const name of ['LICENSE', 'README.md']) {
  await copyFile(join(root, name), join(pluginDirectory, name)).catch(() => undefined)
}

console.log(JSON.stringify({
  marketplace: marketplaceName,
  plugin: pluginName,
  version,
  output,
  entry: join(pluginDirectory, '.mcp.json'),
  runtime: join(runtime, 'server.js'),
  admin: join(runtime, 'admin.js'),
}, null, 2))