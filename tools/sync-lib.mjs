/**
 * Copy the shared library into the plugin package.
 *
 * The model access extension and the MiniMax Code plugin are two separate
 * packages with two separate loaders: neither can import the other, so the
 * shared modules live in one place and are copied into the other. A parity
 * test keeps the copies identical.
 *
 * Usage: node tools/sync-lib.mjs
 */

import { copyFileSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = join(here, '..', 'model-access-extension', 'lib')
const target = join(here, '..', 'lib')

mkdirSync(target, { recursive: true })
const copied = []
for (const name of readdirSync(source)) {
  if (!name.endsWith('.mjs')) continue
  copyFileSync(join(source, name), join(target, name))
  copied.push(name)
}
console.log(`copied ${copied.length} modules into plugin/lib: ${copied.join(', ')}`)
