import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { VERSION } from '../lib/constants.js'

const manifest = JSON.parse(
  await readFile(new URL('../package.json', import.meta.url), 'utf8'),
)

test('manifest targets the DSH 0.4 prerelease line', () => {
  assert.equal(manifest.name, 'dsh-opencode-go')
  assert.equal(manifest.version, VERSION)
  assert.equal(manifest.engines.dsh, '^0.4.0-alpha.1')
})

test('client manifest declares the packages the card and its slots depend on', () => {
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar'))
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-layout'))
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-session-status'))
})
