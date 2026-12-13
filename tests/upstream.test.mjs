import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WorkBuddyUpstream } from '../model-access-extension/lib/upstream.mjs'

/** A fetch double that records the calls it received. */
function recorder(responses) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    const next = responses.shift()
    if (next === undefined) throw new Error(`unexpected request to ${url}`)
    return typeof next === 'function' ? next(url, init) : next
  }
  impl.calls = calls
  return impl
}

/** A JSON response. */
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** A streaming response. */
function stream(body = 'data: {"choices":[]}\n\n') {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const credential = {
  accessToken: 'token-123',
  refreshToken: 'refresh-123',
  uid: 'uid-42',
  domain: 'copilot.tencent.com',
  region: 'cn',
}

describe('chat request', () => {
  it('posts to the shared path with the identity headers', async () => {
    const fetchImpl = recorder([stream()])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    const response = await upstream.chatRequest({
      credential,
      region: 'cn',
      model: { id: 'glm-5.3', reasoning: { defaultEffort: 'high' } },
      input: 'https://example.invalid/v2/chat/completions',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'developer', content: 'hi' }], store: false }),
      },
    })
    assert.equal(response.status, 200)
    const call = fetchImpl.calls[0]
    assert.equal(call.url, 'https://copilot.tencent.com/v2/chat/completions')
    assert.equal(call.init.headers['Authorization'], 'Bearer token-123')
    assert.equal(call.init.headers['X-User-Id'], 'uid-42')
    assert.equal(call.init.headers['X-Product'], 'WorkBuddy')
    const body = JSON.parse(call.init.body)
    assert.equal(body.stream, true)
    assert.equal(body.messages[0].role, 'system')
    assert.equal('store' in body, false)
    assert.match(body.prompt_cache_key, /^wb2a-/)
  })

  it('sends the model’s default effort in place of a provider-default level', async () => {
    const fetchImpl = recorder([stream()])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    await upstream.chatRequest({
      credential,
      region: 'cn',
      model: { id: 'glm-5.3', reasoning: { defaultEffort: 'high' } },
      input: 'https://example.invalid/v2/chat/completions',
      init: { body: JSON.stringify({ reasoning_effort: 'off' }) },
    })
    assert.equal(JSON.parse(fetchImpl.calls[0].init.body).reasoning_effort, 'high')
  })

  it('tries the console path first for the international realm', async () => {
    const fetchImpl = recorder([stream()])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    await upstream.chatRequest({
      credential: { ...credential, region: 'global' },
      region: 'global',
      model: { id: 'glm-5.3' },
      input: 'https://example.invalid/console/chat/completions',
      init: { body: JSON.stringify({ messages: [{ role: 'user', content: 'yo' }] }) },
    })
    assert.equal(fetchImpl.calls[0].url, 'https://www.workbuddy.ai/console/chat/completions')
    const body = JSON.parse(fetchImpl.calls[0].init.body)
    assert.equal(body.messages[0].role, 'system')
  })

  it('falls through to the shared path on a routing miss', async () => {
    const fetchImpl = recorder([new Response('nope', { status: 404 }), stream()])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    const response = await upstream.chatRequest({
      credential: { ...credential, region: 'global' },
      region: 'global',
      model: { id: 'glm-5.3' },
      input: 'https://example.invalid/console/chat/completions',
      init: { body: JSON.stringify({ messages: [] }) },
    })
    assert.equal(response.status, 200)
    assert.equal(fetchImpl.calls.length, 2)
    assert.equal(fetchImpl.calls[1].url, 'https://www.workbuddy.ai/v2/chat/completions')
  })

  it('falls through on an interception page but not on an API refusal', async () => {
    const intercepted = recorder([new Response('<html><title>WAF Block Page</title></html>', { status: 403 }), stream()])
    const upstream = new WorkBuddyUpstream({ fetchImpl: intercepted })
    await upstream.chatRequest({
      credential: { ...credential, region: 'global' },
      region: 'global',
      model: { id: 'glm-5.3' },
      input: 'https://example.invalid/console/chat/completions',
      init: { body: JSON.stringify({ messages: [] }) },
    })
    assert.equal(intercepted.calls.length, 2)

    const refused = recorder([json({ code: 14018, msg: 'Credits exhausted.' }, 403)])
    const upstream2 = new WorkBuddyUpstream({ fetchImpl: refused })
    const response = await upstream2.chatRequest({
      credential: { ...credential, region: 'global' },
      region: 'global',
      model: { id: 'glm-5.3' },
      input: 'https://example.invalid/console/chat/completions',
      init: { body: JSON.stringify({ messages: [] }) },
    })
    assert.equal(response.status, 403)
    assert.equal(refused.calls.length, 1)
  })

  it('does not retry a cancelled message', async () => {
    const controller = new AbortController()
    controller.abort()
    const fetchImpl = recorder([])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    await assert.rejects(() => upstream.chatRequest({
      credential,
      region: 'cn',
      model: { id: 'glm-5.3' },
      input: 'https://example.invalid/v2/chat/completions',
      init: { body: JSON.stringify({ messages: [] }), signal: controller.signal },
    }))
    assert.equal(fetchImpl.calls.length, 0)
  })
})

describe('token refresh', () => {
  it('posts the refresh token and reads the new bundle', async () => {
    const fetchImpl = recorder([json({ code: 0, msg: '', data: { accessToken: 'new', refreshToken: 'r2', expiresIn: 3600 } })])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    const outcome = await upstream.refreshToken(credential)
    assert.equal(outcome.accessToken, 'new')
    assert.equal(outcome.refreshToken, 'r2')
    assert.equal(outcome.expiresInSec, 3600)
    const call = fetchImpl.calls[0]
    assert.equal(call.url, 'https://copilot.tencent.com/v2/plugin/auth/token/refresh')
    assert.equal(call.init.headers['X-Refresh-Token'], 'refresh-123')
    assert.equal(call.init.headers['X-Auth-Refresh-Source'], 'plugin')
  })

  it('fails when the upstream reports an error', async () => {
    const fetchImpl = recorder([json({ code: 12153, msg: 'Offline user session not found' }, 200)])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    await assert.rejects(() => upstream.refreshToken(credential), /session_dead/)
  })

  it('fails when the reply carries no access token', async () => {
    const fetchImpl = recorder([json({ code: 0, msg: '', data: {} })])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    await assert.rejects(() => upstream.refreshToken(credential), /no accessToken/)
  })
})

describe('model catalog', () => {
  const document = {
    code: 0,
    msg: '',
    data: {
      models: [{ id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1_000_000, maxOutputTokens: 48_000, supportsImages: true }],
      agents: [{ name: 'cli', models: ['glm-5.3'] }],
    },
  }

  it('asks the CN endpoint and parses the catalog', async () => {
    const fetchImpl = recorder([json(document)])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    const models = await upstream.fetchModels(credential)
    assert.equal(fetchImpl.calls[0].url, 'https://copilot.tencent.com/console/enterprises/personal/models')
    assert.equal(models.length, 1)
    assert.equal(models[0].id, 'glm-5.3')
  })

  it('asks the international product document with the App-shaped UA', async () => {
    const fetchImpl = recorder([json(document)])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    await upstream.fetchModels({ ...credential, region: 'global' })
    assert.equal(fetchImpl.calls[0].url, 'https://www.workbuddy.ai/v3/config')
    assert.match(fetchImpl.calls[0].init.headers['User-Agent'], /^WorkBuddyAI\//)
  })

  it('reads a catalog the upstream answered without a wrapper', async () => {
    const fetchImpl = recorder([json({
      models: [{ id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1000, maxOutputTokens: 10 }],
      agents: [{ name: 'cli', models: ['glm-5.3'] }],
    })])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    const models = await upstream.fetchModels(credential)
    assert.equal(models.length, 1)
  })
})

describe('credit balance', () => {
  it('sums the personal packages', async () => {
    const fetchImpl = recorder([json({
      code: 0,
      msg: '',
      data: {
        Response: {
          Data: {
            TotalDosage: 100,
            Accounts: [
              { PackageName: 'basic', CycleCapacitySize: 60, CycleCapacityRemain: 40, CycleCapacityUsed: 20, CycleEndTime: '2026-12-31 23:59:59' },
              { PackageName: 'extra', CycleCapacitySize: 40, CycleCapacityRemain: 40, CycleCapacityUsed: 0 },
            ],
          },
        },
      },
    })])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    const credits = await upstream.fetchCredits(credential)
    assert.equal(fetchImpl.calls[0].url, 'https://www.codebuddy.cn/v2/billing/meter/get-user-resource')
    assert.equal(credits.total, 80)
    assert.equal(credits.totalSize, 100)
    assert.equal(credits.accounts.length, 2)
    assert.equal(credits.accounts[0].packageEndTime, '2026-12-31 23:59:59')
  })

  it('reads the enterprise quota for a CN enterprise account', async () => {
    const fetchImpl = recorder([json({ code: 0, msg: '', data: { limitNum: 500, credit: 120, cycleResetTime: '2026-12-31' } })])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    const credits = await upstream.fetchCredits({ ...credential, enterpriseId: 'e-1' })
    assert.equal(fetchImpl.calls[0].url, 'https://www.codebuddy.cn/v2/billing/meter/get-enterprise-user-usage')
    assert.equal(credits.total, 380)
    assert.equal(credits.cycleResetTime, '2026-12-31')
  })

  it('reports an uncapped enterprise quota as a flag, not a number', async () => {
    const fetchImpl = recorder([json({ code: 0, msg: '', data: { limitNum: -1 } })])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    const credits = await upstream.fetchCredits({ ...credential, enterpriseId: 'e-1' })
    assert.equal(credits.unlimited, true)
  })

  it('fails rather than reporting a zero it did not read', async () => {
    const fetchImpl = recorder([json({ code: 0, msg: '', data: { somethingElse: 1 } })])
    const upstream = new WorkBuddyUpstream({ fetchImpl })
    await assert.rejects(() => upstream.fetchCredits({ ...credential, enterpriseId: 'e-1' }), /no recognised quota field/)
  })
})
