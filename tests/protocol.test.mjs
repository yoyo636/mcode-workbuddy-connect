import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CHAT_PATH,
  GLOBAL_CONSOLE_CHAT_PATH,
  billingMeterPaths,
  chatHeaders,
  chatPaths,
  classifyUpstreamError,
  creditsMultiplier,
  modelWithCurrentPromotion,
  normalizeCredits,
  parseModelCatalog,
  pathFallbackStatus,
  prepareChatBody,
  prepareInternationalChatBody,
  realmOf,
  regionOf,
  withPromptCacheKey,
} from '../model-access-extension/lib/protocol.mjs'

describe('realm routing', () => {
  it('reads the realm off the login domain', () => {
    assert.equal(regionOf('copilot.tencent.com'), 'cn')
    assert.equal(regionOf('workbuddy.ai'), 'global')
    assert.equal(regionOf('ai.workbuddy.ai'), 'global')
    assert.equal(regionOf(''), 'cn')
  })

  it('lets an explicit realm win over the domain', () => {
    assert.equal(realmOf({ domain: 'copilot.tencent.com', region: 'global' }), 'global')
    assert.equal(realmOf({ domain: 'workbuddy.ai', region: 'cn' }), 'global')
    assert.equal(realmOf({ domain: '', region: 'cn' }), 'cn')
  })

  it('serves the international deployment its own chat path first', () => {
    assert.deepEqual(chatPaths('cn'), [CHAT_PATH])
    assert.deepEqual(chatPaths('global'), [GLOBAL_CONSOLE_CHAT_PATH, CHAT_PATH])
  })

  it('serves the meter under each realm’s own spelling', () => {
    assert.deepEqual(billingMeterPaths('cn'), ['/v2/billing/meter/get-user-resource'])
    assert.deepEqual(billingMeterPaths('global'), [
      '/billing/meter/get-user-resource',
      '/v2/billing/meter/get-user-resource',
    ])
  })
})

describe('chat headers', () => {
  const credential = {
    accessToken: 'token-123',
    refreshToken: 'refresh-123',
    uid: 'uid-42',
    domain: 'copilot.tencent.com',
  }

  it('carries the identity headers the gateway requires', () => {
    const headers = chatHeaders(credential, 'cn', 'WorkBuddy/5.5.6')
    assert.equal(headers['Authorization'], 'Bearer token-123')
    assert.equal(headers['X-User-Id'], 'uid-42')
    assert.equal(headers['X-No-Enterprise-Id'], '1')
    assert.equal(headers['X-Domain'], 'copilot.tencent.com')
    assert.equal(headers['X-Product'], 'WorkBuddy')
    assert.equal(headers['X-Agent-Purpose'], 'conversation')
    assert.equal(headers['User-Agent'], 'WorkBuddy/5.5.6')
    assert.equal(headers['Accept'], 'application/json, text/event-stream')
  })

  it('never carries the refresh token on a chat request', () => {
    const headers = chatHeaders(credential, 'cn')
    assert.equal(headers['X-Refresh-Token'], undefined)
    assert.equal(JSON.stringify(headers).includes('refresh-123'), false)
  })

  it('declares the international domain whatever the account’s own domain is', () => {
    const headers = chatHeaders({ ...credential, domain: 'some.tenant.example' }, 'global')
    assert.equal(headers['X-Domain'], 'www.workbuddy.ai')
    assert.equal(headers['X-No-Enterprise-Id'], '1')
    assert.equal(headers['X-User-Id'], 'uid-42')
  })

  it('names an enterprise account when the credential carries one', () => {
    const headers = chatHeaders({ ...credential, enterpriseId: 'ent-1' }, 'cn')
    assert.equal(headers['X-Enterprise-Id'], 'ent-1')
    assert.equal(headers['X-No-Enterprise-Id'], undefined)
  })

  it('gives an anonymous request the X-No-* spellings', () => {
    const headers = chatHeaders({ accessToken: '', uid: '', domain: '' }, 'cn')
    assert.equal(headers['X-No-Authorization'], '1')
    assert.equal(headers['X-No-User-Id'], '1')
    assert.equal(headers['X-No-Department-Info'], '1')
  })

  it('derives a stable device identity per account', () => {
    const first = chatHeaders(credential, 'cn')['X-Machine-ID']
    const second = chatHeaders(credential, 'cn')['X-Machine-ID']
    assert.equal(first, second)
    assert.match(first, /^[0-9a-f]{36}$/)
  })
})

describe('chat body rules', () => {
  it('forces streaming and asks for usage', () => {
    const body = JSON.parse(prepareChatBody(JSON.stringify({ model: 'glm-5.3', messages: [] })))
    assert.equal(body.stream, true)
    assert.deepEqual(body.stream_options, { include_usage: true })
  })

  it('translates the max_completion_tokens alias', () => {
    const body = JSON.parse(prepareChatBody(JSON.stringify({ max_completion_tokens: 512 })))
    assert.equal(body.max_tokens, 512)
    assert.equal('max_completion_tokens' in body, false)
  })

  it('keeps an explicit max_tokens and drops the alias', () => {
    const body = JSON.parse(prepareChatBody(JSON.stringify({ max_tokens: 128, max_completion_tokens: 512 })))
    assert.equal(body.max_tokens, 128)
    assert.equal('max_completion_tokens' in body, false)
  })

  it('drops a malformed alias instead of laundering it', () => {
    const body = JSON.parse(prepareChatBody(JSON.stringify({ max_completion_tokens: 0 })))
    assert.equal('max_tokens' in body, false)
  })

  it('rewrites the developer role as system', () => {
    const body = JSON.parse(prepareChatBody(JSON.stringify({
      messages: [{ role: 'developer', content: 'hi' }, { role: 'user', content: 'yo' }],
    })))
    assert.equal(body.messages[0].role, 'system')
    assert.equal(body.messages[1].role, 'user')
  })

  it('drops the OpenAI-only store field', () => {
    const body = JSON.parse(prepareChatBody(JSON.stringify({ store: false })))
    assert.equal('store' in body, false)
  })

  it('flattens the tool_choice spellings the upstream rejects', () => {
    const none = JSON.parse(prepareChatBody(JSON.stringify({ tool_choice: 'none', tools: [{ id: 't' }] })))
    assert.equal('tool_choice' in none, false)
    assert.equal('tools' in none, false)

    const required = JSON.parse(prepareChatBody(JSON.stringify({ tool_choice: { type: 'required' } })))
    assert.equal(required.tool_choice, 'required')

    const named = JSON.parse(prepareChatBody(JSON.stringify({ tool_choice: { type: 'function', function: { name: 'read' } } })))
    assert.equal(named.tool_choice, 'read')
  })

  it('sends the model’s default effort in place of a provider-default level', () => {
    const body = JSON.parse(prepareChatBody(JSON.stringify({ reasoning_effort: 'off' }), { defaultEffort: 'high' }))
    assert.equal(body.reasoning_effort, 'high')
  })

  it('drops the field when the catalog declares no default', () => {
    const body = JSON.parse(prepareChatBody(JSON.stringify({ reasoning_effort: 'default' })))
    assert.equal('reasoning_effort' in body, false)
  })

  it('leaves a real effort level alone', () => {
    const body = JSON.parse(prepareChatBody(JSON.stringify({ reasoning_effort: 'xhigh' }), { defaultEffort: 'high' }))
    assert.equal(body.reasoning_effort, 'xhigh')
  })

  it('returns a body it cannot parse unchanged', () => {
    assert.equal(prepareChatBody('not json'), 'not json')
  })

  it('prepends a system prompt for the international deployment only', () => {
    const body = JSON.parse(prepareInternationalChatBody(JSON.stringify({ messages: [{ role: 'user', content: 'yo' }] })))
    assert.equal(body.messages[0].role, 'system')
    assert.equal(body.messages[1].role, 'user')

    const already = JSON.parse(prepareInternationalChatBody(JSON.stringify({ messages: [{ role: 'system', content: 'mine' }] })))
    assert.equal(already.messages.length, 1)
    assert.equal(already.messages[0].content, 'mine')
  })
})

describe('prompt cache key', () => {
  it('derives a stable, account-scoped key', () => {
    const first = JSON.parse(withPromptCacheKey(JSON.stringify({ messages: [] }), 'uid-42'))
    const second = JSON.parse(withPromptCacheKey(JSON.stringify({ messages: [] }), 'uid-42'))
    assert.equal(first.prompt_cache_key, second.prompt_cache_key)
    assert.match(first.prompt_cache_key, /^wb2a-/)
  })

  it('keeps a key the caller already set', () => {
    const body = JSON.parse(withPromptCacheKey(JSON.stringify({ prompt_cache_key: 'mine' }), 'uid-42'))
    assert.equal(body.prompt_cache_key, 'mine')
  })
})

describe('error classification', () => {
  it('reads an exhausted balance reported as 429', () => {
    assert.equal(classifyUpstreamError(429, '{"code":14018,"msg":"Credits exhausted."}'), 'hard_credit')
  })

  it('reads throttling as a soft rate limit', () => {
    assert.equal(classifyUpstreamError(429, '{"msg":"too many requests"}'), 'soft_rate')
  })

  it('reads a dead session', () => {
    assert.equal(classifyUpstreamError(200, 'Offline user session not found'), 'session_dead')
  })

  it('reads a payment refusal as a hard credit refusal', () => {
    assert.equal(classifyUpstreamError(402, '{}'), 'hard_credit')
    assert.equal(classifyUpstreamError(400, '{"msg":"积分不足"}'), 'hard_credit')
  })

  it('reads the plain statuses', () => {
    assert.equal(classifyUpstreamError(404, ''), 'not_found')
    assert.equal(classifyUpstreamError(503, ''), 'server')
    assert.equal(classifyUpstreamError(400, ''), 'client')
  })
})

describe('path fallback', () => {
  it('falls through on a routing miss', () => {
    assert.equal(pathFallbackStatus(404), true)
    assert.equal(pathFallbackStatus(405), true)
  })

  it('falls through on an interception page, not on an API refusal', () => {
    assert.equal(pathFallbackStatus(403, '<html><title>WAF Block Page</title></html>'), true)
    assert.equal(pathFallbackStatus(403, '{"code":14018,"msg":"Credits exhausted."}'), false)
  })

  it('never falls through on an account-level refusal', () => {
    assert.equal(pathFallbackStatus(429, '{"msg":"Credits exhausted."}'), false)
    assert.equal(pathFallbackStatus(401, ''), false)
    assert.equal(pathFallbackStatus(500, ''), false)
  })
})

describe('credits rendering', () => {
  it('drops the unit word so the display reads the same in every language', () => {
    assert.equal(normalizeCredits('x0.79 credits'), 'x0.79')
    assert.equal(normalizeCredits('x0.79'), 'x0.79')
    assert.equal(normalizeCredits('credits'), undefined)
    assert.equal(normalizeCredits(''), undefined)
  })

  it('reads the numeric multiplier', () => {
    assert.equal(creditsMultiplier('x0.79 credits'), 0.79)
    assert.equal(creditsMultiplier('x0.00'), 0)
    assert.equal(creditsMultiplier('free'), undefined)
  })
})

describe('model catalog', () => {
  const catalog = {
    models: [
      { id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1_000_000, maxOutputTokens: 48_000, supportsImages: true, supportsReasoning: true, onlyReasoning: true, reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high', canDisableThinking: true }, credits: 'x0.79', tags: ['badge:限时免费:#FF0000'] },
      { id: 'off', name: 'Off', maxInputTokens: 1000, maxOutputTokens: 1000, disabled: true },
      { id: 'no-window', name: 'NoWindow', maxInputTokens: 0, maxOutputTokens: 10 },
    ],
    agents: [{ name: 'cli', models: ['glm-5.3'] }],
  }

  it('keeps only the cli agent’s enabled models', () => {
    const models = parseModelCatalog(catalog, false)
    assert.equal(models.length, 1)
    assert.equal(models[0].id, 'glm-5.3')
    assert.equal(models[0].supportsImages, true)
    assert.deepEqual(models[0].reasoning.supportedEfforts, ['low', 'high', 'max'])
    assert.equal(models[0].reasoning.canDisableThinking, true)
    assert.deepEqual(models[0].billing.badges, ['限时免费'])
  })

  it('refuses a catalog with no cli models', () => {
    assert.throws(() => parseModelCatalog({ models: [], agents: [] }, false), /no cli agent models/)
  })

  it('treats a model without image support as text-only', () => {
    const data = {
      models: [{ id: 'text-only', name: 'T', maxInputTokens: 100, maxOutputTokens: 10, supportsImages: false }],
      agents: [{ name: 'cli', models: ['text-only'] }],
    }
    assert.equal(parseModelCatalog(data, false)[0].supportsImages, false)
  })
})

describe('promotions', () => {
  const base = {
    id: 'hy4-preview',
    name: 'Hy4 preview',
    contextWindow: 300_000,
    maxTokens: 64_000,
    supportsImages: true,
    reasoning: { supports: true, onlyReasoning: true, canDisableThinking: false },
    billing: { credits: 'x0.00', free: true, badges: ['Free now'] },
  }

  it('reverts the rate when the promotion has ended', () => {
    const ended = modelWithCurrentPromotion({
      ...base,
      promotions: [{ start: 1000, end: 2000, factor: 0, label: 'Free now', priority: 1 }],
    }, 5000)
    assert.equal(ended.billing.rateUnknown, true)
    assert.equal(ended.billing.free, false)
    assert.deepEqual(ended.billing.expiredPromotions, ['Free now'])
  })

  it('applies a promotion that is in force', () => {
    const live = modelWithCurrentPromotion({
      ...base,
      billing: { credits: 'x2.00', free: false, badges: [] },
      promotions: [{ start: 1000, end: 9000, factor: 0, label: 'Free now', priority: 1 }],
    }, 5000)
    assert.equal(live.billing.credits, 'x0.00')
    assert.equal(live.billing.free, true)
    assert.deepEqual(live.billing.badges, ['Free now'])
  })
})
