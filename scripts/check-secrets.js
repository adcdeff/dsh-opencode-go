/**
 * Conservative secret scan for runtime files.
 *
 * This is a guard against accidentally committing a real OpenCode key or a
 * bearer token, not a general-purpose detector. Documentation examples are
 * excluded; runtime files must not contain any key material at all.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import process from 'node:process'

const root = process.cwd()
const files = ['index.js', 'client.js', 'package.json', 'cordis.patch.yml']
const dirs = ['lib', 'scripts']
const patterns = [
  /\boc_sk_[A-Za-z0-9_-]{16,}\b/,
  /\b(?:sk|ak)-[A-Za-z0-9_-]{24,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{24,}\b/,
]

/**
 * @param {string} dir - directory.
 * @returns {string[]} files.
 */
function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const stat = statSync(path)
    if (stat.isDirectory()) out.push(...walk(path))
    else if (name.endsWith('.js') || name.endsWith('.json') || name.endsWith('.yml')) out.push(path)
  }
  return out
}

for (const dir of dirs) {
  try {
    files.push(...walk(join(root, dir)))
  } catch {
    // A missing optional directory is fine.
  }
}

let hits = 0
for (const file of files) {
  let text
  try {
    text = readFileSync(join(root, file), 'utf8')
  } catch {
    continue
  }
  for (const pattern of patterns) {
    if (pattern.test(text)) {
      console.error(`possible secret material in ${relative(root, file)} (${pattern})`)
      hits++
    }
  }
}

if (hits > 0) process.exit(1)
console.log('secret scan passed')
