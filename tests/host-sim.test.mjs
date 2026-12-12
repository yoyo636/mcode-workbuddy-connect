/**
 * The host simulator, run as part of the suite.
 *
 * It is the only check that exercises the package the way the host does: the
 * manifest is parsed by the host's own parser, the handler table is checked
 * by the host's own validator, and a full session runs against a fake
 * upstream.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, '..', 'tools', 'host-sim.mjs')

describe('host simulator', () => {
  it('passes every check', () => {
    const run = spawnSync(process.execPath, [script], { encoding: 'utf8' })
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
    assert.equal(run.status, 0, output)
    const summary = output.match(/(\d+)\/(\d+) checks passed/)
    assert.ok(summary !== null, `no summary in the output:\n${output}`)
    assert.equal(summary[1], summary[2], output)
    assert.ok(Number(summary[2]) >= 20, 'the simulator should cover the whole session')
  })
})
