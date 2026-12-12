/**
 * Syntax and JSON checks that need no dependencies.
 *
 * `node --check` is used because these files are ESM and because the Client
 * module deliberately contains browser-only globals. JSON files are parsed.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import process from 'node:process'

const root = process.cwd()
const skipDirs = new Set(['node_modules', '.git', '.github', 'coverage', 'dist', 'docs', 'locale'])

/**
 * @param {string} dir - directory to walk.
 * @returns {string[]} JavaScript files.
 */
function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    if (skipDirs.has(name)) continue
    const path = join(dir, name)
    const stat = statSync(path)
    if (stat.isDirectory()) out.push(...walk(path))
    else if (name.endsWith('.js') || name.endsWith('.mjs')) out.push(path)
  }
  return out
}

let failed = false
for (const file of walk(root)) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' })
  if (result.status !== 0) {
    console.error(`syntax check failed: ${relative(root, file)}`)
    failed = true
  }
}

for (const file of ['package.json']) {
  try {
    JSON.parse(readFileSync(join(root, file), 'utf8'))
  } catch (error) {
    console.error(`invalid JSON: ${file}: ${error.message}`)
    failed = true
  }
}

for (const dir of ['locale', 'docs']) {
  let names = []
  try {
    names = readdirSync(join(root, dir))
  } catch {
    continue
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      JSON.parse(readFileSync(join(root, dir, name), 'utf8'))
    } catch (error) {
      console.error(`invalid JSON: ${dir}/${name}: ${error.message}`)
      failed = true
    }
  }
}

if (failed) process.exit(1)
console.log('syntax and JSON checks passed')
