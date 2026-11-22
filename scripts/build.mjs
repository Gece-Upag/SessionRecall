import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const input = new URL('../src/', import.meta.url)
const output = new URL('../dist/', import.meta.url)
const files = await readdir(input, { recursive: true, withFileTypes: true })

for (const file of files) {
  if (!file.isFile() || !file.name.endsWith('.ts')) continue
  const source = join(file.parentPath, file.name)
  const target = join(fileURLToPath(output), relative(fileURLToPath(input), source).replace(/\.ts$/, '.js'))
  const contents = await readFile(source, 'utf8')
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, stripTypeScriptTypes(contents))
}
