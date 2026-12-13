/**
 * A local stand-in for the MiniMax Code host.
 *
 * It does what the host does with a model access extension: parse the
 * manifest with the host's own parser, check the handler table against it,
 * then run a session — sign in, list the models, bind a transport, send a
 * message, read the credit balance and renew an expired token — against a fake
 * WorkBuddy upstream.
 *
 * Usage: node tools/host-sim.mjs
 */

import { mkdtempSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadSdk } from './sdk.mjs'

// The shared state goes to a scratch directory: the simulator signs in, and
// that must not touch the real one.
process.env['WORKBUDDY_CONNECT_HOME'] = mkdtempSync(join(tmpdir(), 'workbuddy-sim-'))

const here = dirname(fileURLToPath(import.meta.url))
const packageDir = join(here, '..', 'model-access-extension')

/** Every request the fake upstream received. */
const received = []

/** The fake WorkBuddy upstream. */
const upstream = {
  token: 'access-1',
  refreshToken: 'refresh-1',
  expiresIn: 3600,
  /** How many times the upstream has issued a new token. */
  generation: 0,
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** The fake upstream's router. */
async function fakeFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : input.url
  const method = init.method ?? 'GET'
  const body = typeof init.body === 'string' ? init.body : ''
  received.push({ url, method, headers: init.headers ?? {}, body })

  if (url.includes('/v2/plugin/auth/state')) {
    return json({ code: 0, msg: '', data: { state: 'state-1', authUrl: 'https://example.invalid/authorize?state=state-1' } })
  }
  if (url.includes('/v2/plugin/auth/token/refresh')) {
    upstream.generation += 1
    upstream.token = `access-${upstream.generation + 1}`
    upstream.refreshToken = `refresh-${upstream.generation + 1}`
    return json({ code: 0, msg: '', data: { accessToken: upstream.token, refreshToken: upstream.refreshToken, expiresIn: 3600 } })
  }
  if (url.includes('/v2/plugin/auth/token')) {
    if (received.filter(call => call.url.includes('/auth/token')).length === 1) {
      return json({ code: 11217, msg: 'pending' })
    }
    return json({
      code: 0,
      msg: '',
      data: { accessToken: upstream.token, refreshToken: upstream.refreshToken, expiresIn: upstream.expiresIn, domain: 'copilot.tencent.com' },
    })
  }
  if (url.includes('/v2/plugin/login/account')) {
    return json({ code: 0, msg: '', data: { uid: 'uid-42', nickname: 'Ann' } })
  }
  if (url.includes('/console/enterprises/personal/models')) {
    return json({
      code: 0,
      msg: '',
      data: {
        models: [
          { id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1_000_000, maxOutputTokens: 48_000, supportsImages: true, supportsReasoning: true, onlyReasoning: true, reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high', canDisableThinking: true }, credits: 'x0.79' },
          { id: 'glm-5.1', name: 'GLM-5.1', maxInputTokens: 200_000, maxOutputTokens: 48_000, supportsImages: false, supportsReasoning: true, onlyReasoning: true, reasoning: { defaultEffort: 'medium', canDisableThinking: false }, credits: 'x0.79 credits' },
        ],
        agents: [{ name: 'cli', models: ['glm-5.3', 'glm-5.1'] }],
      },
    })
  }
  if (url.includes('/v3/config')) {
    return json({
      models: [{ id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1_000_000, maxOutputTokens: 48_000, supportsImages: true, supportsReasoning: true, onlyReasoning: true, reasoning: { supportedEfforts: ['high'], defaultEffort: 'high', canDisableThinking: false }, credits: 'x0.79' }],
      agents: [{ name: 'cli', models: ['glm-5.3'] }],
    })
  }
  if (url.includes('/v2/billing/meter/get-user-resource')) {
    return json({
      code: 0,
      msg: '',
      data: {
        Response: {
          Data: {
            TotalDosage: 100,
            Accounts: [{ PackageName: 'basic', CycleCapacitySize: 100, CycleCapacityRemain: 80, CycleCapacityUsed: 20, CycleEndTime: '2026-12-31 23:59:59' }],
          },
        },
      },
    })
  }
  if (url.includes('/chat/completions')) {
    const payload = JSON.parse(body)
    const answer = `echo: ${payload.messages.at(-1)?.content ?? ''}`
    const frame = {
      id: 'chat-1',
      object: 'chat.completion.chunk',
      model: payload.model,
      choices: [{ index: 0, delta: { content: answer }, finish_reason: null }],
    }
    const sse = `data: ${JSON.stringify(frame)}\n\ndata: ${JSON.stringify({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  return json({ code: 404, msg: `no route for ${method} ${url}` }, 404)
}

// The extension captures `globalThis.fetch` when it is loaded, so the fake has
// to be in place first.
globalThis.fetch = fakeFetch

const manifest = JSON.parse(await readFile(join(packageDir, 'model-access.json'), 'utf8'))
const extension = (await import(pathToFileURL(join(packageDir, 'index.mjs')).href)).default

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : ` — ${detail}`}`)
}

// 1. The manifest parses under the host's own parser.
const sdk = await loadSdk()
if (sdk === undefined) {
  check('host SDK available', false, 'MiniMax Code.app not found')
} else {
  let parsed
  try {
    parsed = sdk.manifest.parseModelAccessManifest(manifest)
    check('manifest parses under the host SDK', true, `${parsed.name} ${parsed.version}`)
  } catch (error) {
    check('manifest parses under the host SDK', false, String(error?.message ?? error))
  }

  // 2. The handler table matches the manifest.
  try {
    sdk.validation.validateModelAccessExtension(parsed ?? manifest, extension)
    check('handler table matches the manifest', true)
  } catch (error) {
    check('handler table matches the manifest', false, String(error?.message ?? error))
  }
}

// 3. The sign-in flow.
const source = extension.sources.workbuddy
const flow = await source.login.browser.begin({ signal: new AbortController().signal, dataDir: undefined })
check('login offers a browser URL', flow.view?.kind === 'browser' && flow.view.url.startsWith('https://'), flow.view?.url)
const signedIn = await flow.result
check('login resolves a credential', signedIn?.kind === 'direct-owned' && signedIn.providerId === 'workbuddy')
check('the credential carries the account', signedIn?.payload?.uid === 'uid-42' && signedIn?.payload?.nickname === 'Ann')

// 4. The host resolves the owned credential.
const ctx = { dataDir: undefined, signal: undefined }
const resolved = await extension.providers.workbuddy.resolveOwned(ctx, { providerId: 'workbuddy' }, signedIn.payload)
check('resolveOwned returns identity and payload', resolved.identity.providerId === 'workbuddy' && resolved.payload.accessToken === 'access-1')

// 5. The model catalog.
const models = await extension.providers.workbuddy.models(ctx, { providerId: 'workbuddy' }, resolved)
check('the catalog lists the upstream models', models.length === 2, models.map(model => model.id).join(', '))
check('the model entry carries the rate', models[0].name === 'GLM-5.3 · x0.79', models[0].name)
check('a text-only model declares one modality', models[1].input.length === 1 && models[1].input[0] === 'text')
check('the thinking levels are the declared ones', models[0].reasoning.join(',') === 'low,high,max,none', models[0].reasoning.join(','))

// 6. The transport.
const transport = await extension.providers.workbuddy.bindTransport(ctx, resolved, models[0])
check('the transport speaks the OpenAI dialect', transport.api === 'openai-completions' && transport.modelId === 'glm-5.3')

const response = await transport.fetch(`${transport.baseUrl}/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'developer', content: 'sys' }, { role: 'user', content: 'hello' }], store: false }),
})
const text = await response.text()
check('the chat request succeeds', response.status === 200, `http ${response.status}`)
check('the answer streams back', text.includes('echo: hello'))
const chatCall = received.find(call => call.url.includes('/chat/completions'))
check('the chat request went to the domestic path', chatCall?.url === 'https://copilot.tencent.com/v2/chat/completions', chatCall?.url)
check('the chat request carries the identity headers', chatCall?.headers['X-User-Id'] === 'uid-42' && chatCall?.headers['Authorization'] === 'Bearer access-1')
const sentBody = JSON.parse(chatCall.body)
check('the chat body was rewritten for the upstream', sentBody.stream === true && sentBody.messages[0].role === 'system' && !('store' in sentBody))
check('the chat body carries a cache key', typeof sentBody.prompt_cache_key === 'string')

// 7. The credit balance.
const usage = await extension.providers.workbuddy.usage(ctx, { providerId: 'workbuddy' }, resolved)
check('the balance is readable', usage.status === 'available' && usage.windows.length === 2, JSON.stringify(usage.windows?.map(w => w.name)))
check('the expiry is reported', usage.expiryStatus === 'known' && typeof usage.windows[0].runsOutAt === 'number')

// 8. A renewal after the token expired.
upstream.expiresIn = 0
const expired = { ...resolved.payload, expiresAt: Date.now() - 1000 }
const renewed = await extension.providers.workbuddy.renewOwned(ctx, { providerId: 'workbuddy' }, { payload: expired })
check('an expired token is renewed', renewed.payload.accessToken === 'access-2', renewed.payload.accessToken)

// 9. The failure classification the host acts on.
const classified = extension.providers.workbuddy.classifyError({ status: 429, body: '{"code":14018,"msg":"Credits exhausted."}' })
check('an exhausted balance is terminal', classified.category === 'quota' && classified.retryable === false)

// 10. The sign-in without a browser.
const imported = await extension.sources.workbuddy.login.import.begin({ dataDir: undefined })
check('the import flow offers a form', imported.view?.kind === 'secret-form' && imported.view.fields.length === 3)
const submit = imported.submit
await submit({
  document: JSON.stringify({
    auth: { accessToken: 'imported-1', refreshToken: 'imported-r', expiresAt: Math.floor(Date.now() / 1000) + 3600, domain: 'copilot.tencent.com' },
    account: { uid: 'uid-99', nickname: 'Bo' },
  }),
})
const importedCredential = await imported.result
check('a pasted document becomes a credential', importedCredential?.payload?.accessToken === 'imported-1' && importedCredential?.payload?.uid === 'uid-99')

// 11. A document for the other realm is refused.
let refused = false
try {
  const other = await extension.sources['workbuddy-ai'].login.import.begin({ dataDir: undefined })
  await other.submit({
    document: JSON.stringify({ auth: { accessToken: 'a', domain: 'copilot.tencent.com' }, region: 'cn' }),
  })
  await other.result
} catch {
  refused = true
}
check('a document for the other realm is refused', refused)

// 12. A proactive renewal: an expired credential is refreshed on resolution.
const expiredPayload = { ...resolved.payload, accessToken: 'access-old', expiresAt: Date.now() - 1000 }
const renewedOnResolve = await extension.providers.workbuddy.resolveOwned(ctx, { providerId: 'workbuddy' }, expiredPayload)
check('an expired credential is renewed on resolution', renewedOnResolve.payload.accessToken.startsWith('access-') && renewedOnResolve.payload.accessToken !== 'access-old', renewedOnResolve.payload.accessToken)

// 13. The international realm serves its own document and host.
const international = await extension.providers['workbuddy-ai'].models(ctx, { providerId: 'workbuddy-ai' }, {
  payload: { accessToken: 'a', refreshToken: 'r', uid: 'u', domain: 'workbuddy.ai', region: 'global', expiresAt: Date.now() + 3_600_000 },
})
check('the international catalog is read from its own document', international.length === 1 && international[0].id === 'glm-5.3')
const internationalTransport = await extension.providers['workbuddy-ai'].bindTransport(ctx, {
  payload: { accessToken: 'a', refreshToken: 'r', uid: 'u', domain: 'workbuddy.ai', region: 'global', expiresAt: Date.now() + 3_600_000 },
}, international[0])
check('the international transport points at its own host', internationalTransport.baseUrl === 'https://www.workbuddy.ai/console', internationalTransport.baseUrl)
const internationalResponse = await internationalTransport.fetch(`${internationalTransport.baseUrl}/chat/completions`, {
  method: 'POST',
  body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] }),
})
const internationalCall = received.find(call => call.url.includes('www.workbuddy.ai') && call.url.includes('chat/completions'))
check('the international request goes to the console path', internationalCall?.url === 'https://www.workbuddy.ai/console/chat/completions', internationalCall?.url)
check('the international body carries a leading system prompt', JSON.parse(internationalCall.body).messages[0].role === 'system')
await internationalResponse.text()

const failed = checks.filter(check => !check.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) process.exitCode = 1
