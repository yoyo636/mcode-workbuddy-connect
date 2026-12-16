/**
 * A local OpenAI-compatible endpoint in front of WorkBuddy.
 *
 * MiniMax Code can be pointed at any OpenAI-compatible base URL: its provider
 * table maps `@ai-sdk/openai-compatible` onto the `openai-completions`
 * transport, and the base URL is used as written (`${base}/chat/completions`).
 * So a small local server turns WorkBuddy into a provider the host speaks
 * natively — no model access extension, no remote feature flag.
 *
 * The server binds to the loopback interface only. It answers:
 *
 * - `GET  /healthz` — liveness and the bound port.
 * - `GET  /v1/models` — the upstream catalog in OpenAI's model-list shape.
 * - `POST /v1/chat/completions` — a chat, relayed to the upstream.
 *
 * The credential comes from the shared state directory, and an expired access
 * token is renewed on the fly.
 */

import { createServer } from 'node:http'
import { REGION_CN, REGION_GLOBAL, realmOf } from './protocol.mjs'
import { needsRefresh, payloadAfterRefresh } from './credential.mjs'
import { configuredPort } from './provider-config.mjs'
import { AnthropicStream, toAnthropicMessage, toOpenAiBody } from './anthropic-bridge.mjs'
import * as store from './store.mjs'

/** The loopback host the server binds to. */
export const HOST = '127.0.0.1'

/**
 * Whether something already serves the proxy on a port.
 *
 * The proxy may run as a separate daemon (registered with launchd) while the
 * plugin's MCP server is also around; the second one must not fight the first
 * for the port.
 */
export async function proxyHealthy(port, timeoutMs = 1500) {
  try {
    const response = await fetch(`http://${HOST}:${port}/healthz`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) return false
    const body = await response.json()
    return body?.ok === true
  } catch {
    return false
  }
}

/** The fixed ports the proxies use, one per realm. */
export const DEFAULT_PORTS = { workbuddy: 18793, 'workbuddy-ai': 18794 }

/** The port of one realm; the environment may move it. */
export function defaultPort(providerId) {
  const override = providerId === 'workbuddy-ai'
    ? process.env['WORKBUDDY_PROXY_PORT_GLOBAL']
    : process.env['WORKBUDDY_PROXY_PORT']
  const parsed = Number(override)
  if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed
  return DEFAULT_PORTS[providerId] ?? 18793
}

/** One JSON body, read with a ceiling. */
async function readJsonBody(request, limit = 8 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  return chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8')
}

/** The local proxy. */
export class WorkBuddyProxy {
  /**
   * @param {object} options
   * @param {import('./upstream.mjs').WorkBuddyUpstream} options.upstream - the upstream client.
   * @param {string} [options.providerId] - the realm to serve; defaults to the domestic one.
   * @param {number} [options.port] - the port to bind; 0 asks the OS for a free one.
   */
  constructor(options) {
    this.upstream = options.upstream
    this.providerId = options.providerId ?? 'workbuddy'
    this.requestedPort = options.port
    this.server = undefined
    this.port = 0
    /** Whether the port is served by another process (a daemon). */
    this.external = false
  }

  /**
   * The port to bind.
   *
   * The host's configuration wins: it already points at a port for this
   * provider, and it rewrites that file from its own state, so the proxy has
   * to serve where the host expects it. Only when the configuration says
   * nothing yet does the fixed default come into play.
   */
  async resolvePort() {
    if (this.requestedPort !== undefined) return this.requestedPort
    const configured = await configuredPort(this.providerId)
    this.requestedPort = configured ?? defaultPort(this.providerId)
    return this.requestedPort
  }

  /** The base URL the host should call. */
  baseUrl() {
    return `http://${HOST}:${this.port}/v1`
  }

  /** Bind and start serving. */
  async start() {
    if (this.server !== undefined) return this.port
    // A daemon may already hold the port; then there is nothing to bind.
    const wanted = await this.resolvePort()
    if (await proxyHealthy(wanted)) {
      this.external = true
      this.port = wanted
      return this.port
    }
    this.server = createServer((request, response) => {
      this.handle(request, response).catch(error => {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: String(error?.message ?? error) } }))
      })
    })
    // Loopback only: the proxy carries the account's credential.
    this.server.listen(await this.resolvePort(), HOST)
    await new Promise((resolve, reject) => {
      this.server.once('listening', resolve)
      this.server.once('error', reject)
    })
    const address = this.server.address()
    this.port = typeof address === 'object' && address !== null ? address.port : this.requestedPort
    return this.port
  }

  /** Stop serving. A daemon's proxy is left alone. */
  async stop() {
    if (this.server === undefined) return
    this.external = false
    const server = this.server
    this.server = undefined
    await new Promise(resolve => server.close(() => resolve()))
  }

  /** The credential of the served realm, renewed when it is about to expire. */
  async credential() {
    const payload = await store.readCredential(this.providerId)
    if (payload === undefined) throw new Error('workbuddy: not signed in')
    if (!needsRefresh(payload)) return payload
    if (!payload.refreshToken) return payload
    const outcome = await this.upstream.refreshToken(payload)
    const refreshed = payloadAfterRefresh(payload, outcome)
    await store.writeCredential(this.providerId, refreshed)
    return refreshed
  }

  /** The upstream catalog, in the shape the host's model table wants. */
  async catalog() {
    const credential = await this.credential()
    const models = await this.upstream.fetchModels(credential)
    return models
  }

  /** Route one request. */
  async handle(request, response) {
    const url = new URL(request.url ?? '/', `http://${HOST}:${this.port}`)
    const path = url.pathname.replace(/\/+$/u, '') || '/'

    if (request.method === 'GET' && path === '/healthz') {
      return this.json(response, { ok: true, port: this.port, providerId: this.providerId })
    }
    if (request.method === 'GET' && (path === '/v1/models' || path === '/models')) {
      const models = await this.catalog()
      return this.json(response, {
        object: 'list',
        data: models.map(model => ({
          id: model.id,
          object: 'model',
          created: 0,
          owned_by: 'workbuddy',
        })),
      })
    }
    if (request.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
      return await this.chat(request, response)
    }
    if (request.method === 'POST' && (path === '/v1/messages' || path === '/messages')) {
      return await this.messages(request, response)
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { message: `no route for ${request.method} ${path}` } }))
  }

  /** Relay one chat to the upstream, streaming the answer back untouched. */
  async chat(request, response) {
    const body = await readJsonBody(request)
    const credential = await this.credential()
    const region = realmOf(credential)
    let payload
    try {
      payload = JSON.parse(body)
    } catch {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'the request body is not JSON' } }))
      return
    }
    const modelId = typeof payload.model === 'string' ? payload.model : ''
    const known = (await this.catalog().catch(() => [])).find(model => model.id === modelId)
    const upstream = await this.upstream.chatRequest({
      credential,
      region,
      model: known ?? { id: modelId },
      input: 'https://workbuddy.local/v1/chat/completions',
      init: { method: 'POST', body },
    })
    response.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') ?? 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    if (!upstream.body) {
      response.end()
      return
    }
    // The upstream streams; the host reads the same stream.
    for await (const chunk of upstream.body) response.write(chunk)
    response.end()
  }

  /**
   * Serve one Anthropic Messages request.
   *
   * The host speaks the Anthropic dialect whenever a provider does not name
   * another one (the managed MiniMax provider is Anthropic), so this endpoint
   * is what keeps such a provider working: the request is translated into the
   * upstream's OpenAI dialect, and the upstream's stream is translated back
   * into Anthropic events.
   */
  async messages(request, response) {
    const body = await readJsonBody(request)
    const credential = await this.credential()
    const region = realmOf(credential)
    let payload
    try {
      payload = JSON.parse(body)
    } catch {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'the request body is not JSON' } }))
      return
    }
    const modelId = typeof payload.model === 'string' ? payload.model : ''
    const known = (await this.catalog().catch(() => [])).find(model => model.id === modelId)
    const wantsStream = payload.stream !== false
    const upstream = await this.upstream.chatRequest({
      credential,
      region,
      model: known ?? { id: modelId },
      input: 'https://workbuddy.local/v1/messages',
      init: {
        method: 'POST',
        body: JSON.stringify(toOpenAiBody(payload, { defaultEffort: known?.reasoning?.defaultEffort })),
      },
    })

    if (!wantsStream) {
      // The upstream only streams: the answer is assembled and answered as one
      // message.
      const text = await upstream.text()
      let assembled = ''
      let finish = 'end_turn'
      let usage = {}
      for (const frame of text.split('\n\n')) {
        const line = frame.split('\n').find(entry => entry.startsWith('data: '))
        if (line === undefined) continue
        const data = line.slice(6).trim()
        if (data === '' || data === '[DONE]') continue
        try {
          const parsed = JSON.parse(data)
          assembled += parsed.choices?.[0]?.delta?.content ?? ''
          finish = parsed.choices?.[0]?.finish_reason ?? finish
          if (parsed.usage) usage = parsed.usage
        } catch {}
      }
      const message = toAnthropicMessage({
        id: 'msg_workbuddy',
        model: payload.model,
        choices: [{ message: { content: assembled }, finish_reason: finish }],
        usage: { prompt_tokens: usage.prompt_tokens ?? 0, completion_tokens: usage.completion_tokens ?? 0 },
      }, payload.model)
      const answer = JSON.stringify(message)
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(answer) })
      response.end(answer)
      return
    }

    response.writeHead(upstream.status, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    if (!upstream.body) {
      response.end()
      return
    }
    const bridge = new AnthropicStream(payload.model)
    const decoder = new TextDecoder()
    for await (const chunk of upstream.body) {
      const events = bridge.push(decoder.decode(chunk, { stream: true }))
      if (events !== '') response.write(events)
    }
    response.write(bridge.end())
    response.end()
  }

  /** Answer with JSON. */
  json(response, value) {
    const body = JSON.stringify(value)
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
    response.end(body)
  }
}

/** The realm a payload belongs to, for the host's own bookkeeping. */
export function regionOfPayload(payload) {
  return realmOf(payload) === REGION_GLOBAL ? REGION_GLOBAL : REGION_CN
}
