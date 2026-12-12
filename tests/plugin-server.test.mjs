import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const serverPath = join(here, '..', 'plugin', 'workbuddy-server.mjs')

const home = mkdtempSync(join(tmpdir(), 'workbuddy-server-'))

/** A running MCP server, spoken to over stdio. */
class Server {
  constructor() {
    this.child = spawn(process.execPath, [serverPath], {
      env: { ...process.env, WORKBUDDY_CONNECT_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.buffer = ''
    this.waiters = new Map()
    this.nextId = 1
    this.child.stdout.on('data', chunk => {
      this.buffer += chunk.toString('utf8')
      let index
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).trim()
        this.buffer = this.buffer.slice(index + 1)
        if (!line) continue
        const message = JSON.parse(line)
        const waiter = this.waiters.get(message.id)
        if (waiter !== undefined) {
          this.waiters.delete(message.id)
          waiter(message)
        }
      }
    })
  }

  request(method, params) {
    const id = this.nextId++
    const promise = new Promise(resolve => this.waiters.set(id, resolve))
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return promise
  }

  call(tool, args) {
    return this.request('tools/call', { name: tool, arguments: args })
  }

  stop() {
    this.child.kill()
  }
}

let server

before(() => {
  server = new Server()
})

after(() => {
  server.stop()
  rmSync(home, { recursive: true, force: true })
})

/** The tool result, parsed. An error answers in plain text. */
function payload(message) {
  const text = message.result?.content?.[0]?.text ?? ''
  if (text === '') return { isError: message.result?.isError === true, value: undefined }
  try {
    return { isError: message.result?.isError === true, value: JSON.parse(text) }
  } catch {
    return { isError: message.result?.isError === true, value: text }
  }
}

describe('the MCP server', () => {
  it('answers the handshake', async () => {
    const message = await server.request('initialize', { protocolVersion: '2025-06-18' })
    assert.equal(message.result.serverInfo.name, 'workbuddy')
    assert.equal(message.result.capabilities.tools !== undefined, true)
  })

  it('lists the tools the panel uses', async () => {
    const message = await server.request('tools/list')
    const names = message.result.tools.map(tool => tool.name)
    for (const name of ['status', 'models', 'set_model_enabled', 'probe_effort', 'checkin_now', 'checkin_settings', 'signin_start', 'signin_import', 'logout']) {
      assert.ok(names.includes(name), `missing tool ${name}`)
    }
  })

  it('reports a signed-out account', async () => {
    const message = await server.call('status', { providerId: 'workbuddy' })
    const { value } = payload(message)
    assert.equal(value.signedIn, false)
    assert.equal(value.checkin.enabled, true)
  })

  it('reads and writes the check-in schedule', async () => {
    const set = payload(await server.call('checkin_settings', { enabled: true, hour: 8, minute: 30 }))
    assert.equal(set.value.hour, 8)
    assert.equal(set.value.minute, 30)
    const read = payload(await server.call('checkin_settings', {}))
    assert.equal(read.value.hour, 8)
  })

  it('imports a credential and reports the account', async () => {
    const document = JSON.stringify({
      auth: { accessToken: 'a', refreshToken: 'r', expiresAt: Math.floor(Date.now() / 1000) + 3600, domain: 'copilot.tencent.com' },
      account: { uid: 'uid-99', nickname: 'Bo' },
    })
    const imported = payload(await server.call('signin_import', { providerId: 'workbuddy', document }))
    assert.equal(imported.isError, false)
    assert.equal(imported.value.uid, 'uid-99')

    const status = payload(await server.call('status', { providerId: 'workbuddy' }))
    assert.equal(status.value.signedIn, true)
    assert.equal(status.value.nickname, 'Bo')
  })

  it('refuses a document for the other realm', async () => {
    const document = JSON.stringify({ auth: { accessToken: 'a', domain: 'copilot.tencent.com' }, region: 'cn' })
    const result = payload(await server.call('signin_import', { providerId: 'workbuddy-ai', document }))
    assert.equal(result.isError, true)
    assert.match(String(result.value), /国内版/)
  })

  it('switches a model off and back on', async () => {
    const off = payload(await server.call('set_model_enabled', { providerId: 'workbuddy', modelId: 'glm-5.1', enabled: false }))
    assert.deepEqual(off.value.disabled, ['glm-5.1'])
    const on = payload(await server.call('set_model_enabled', { providerId: 'workbuddy', modelId: 'glm-5.1', enabled: true }))
    assert.deepEqual(on.value.disabled, [])
  })

  it('lists the models with their switches', async () => {
    await server.call('set_model_enabled', { providerId: 'workbuddy', modelId: 'glm-5.1', enabled: false })
    const models = payload(await server.call('models', { providerId: 'workbuddy' }))
    const row = models.value.models.find(model => model.id === 'glm-5.1')
    assert.equal(row.enabled, false)
    const other = models.value.models.find(model => model.id !== 'glm-5.1')
    assert.equal(other.enabled, true)
    await server.call('set_model_enabled', { providerId: 'workbuddy', modelId: 'glm-5.1', enabled: true })
  })

  it('keeps the check-in log', async () => {
    const entry = payload(await server.call('checkin_now', { providerId: 'workbuddy' }))
    assert.ok(['claimed', 'already-claimed', 'no-campaign', 'error'].includes(entry.value.status))
    const log = payload(await server.call('checkin_log', { providerId: 'workbuddy' }))
    assert.equal(log.value.entries.length >= 1, true)
  })

  it('reports an unknown tool', async () => {
    const message = await server.call('nope', {})
    assert.equal(message.result.isError, true)
  })
})
