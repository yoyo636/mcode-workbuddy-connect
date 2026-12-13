/**
 * The two copies of the shared library.
 *
 * The model access extension and the MiniMax Code plugin are separate
 * packages: neither can import the other, so the shared modules are copied
 * from `extension/lib` into `plugin/lib` by `tools/sync-lib.mjs`. This test
 * is what keeps the copy honest.
 */

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const extensionLib = join(here, '..', 'model-access-extension', 'lib')
const pluginLib = join(here, '..', 'lib')

/** The modules the plugin owns alone. */
const pluginOnly = new Set(['checkin.mjs', 'probe.mjs', 'tools.mjs'])

describe('the shared library', () => {
  it('has a copy of every shared module', () => {
    const shared = readdirSync(extensionLib).filter(name => name.endsWith('.mjs'))
    assert.ok(shared.length >= 7)
    for (const name of shared) {
      assert.ok(readdirSync(pluginLib).includes(name), `plugin/lib is missing ${name}`)
    }
  })

  it('keeps the copies identical', () => {
    for (const name of readdirSync(extensionLib).filter(entry => entry.endsWith('.mjs'))) {
      const source = readFileSync(join(extensionLib, name), 'utf8')
      const copy = readFileSync(join(pluginLib, name), 'utf8')
      assert.equal(copy, source, `plugin/lib/${name} differs; run node tools/sync-lib.mjs`)
    }
  })

  it('keeps the plugin-only modules out of the extension', () => {
    const extensionModules = readdirSync(extensionLib)
    for (const name of pluginOnly) {
      assert.equal(extensionModules.includes(name), false, `extension/lib must not carry ${name}`)
    }
  })
})
