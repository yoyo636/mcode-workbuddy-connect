/**
 * WorkBuddy (CodeBuddy / copilot.tencent.com) wire protocol.
 *
 * Ported from masknull/dsh-workbuddy-connect (MIT) — the DeepSeek Harness
 * plugin that brought the same upstream into DSH. Only the transport shape
 * changed there; the endpoints, headers, request-body rules and error
 * classification are the upstream's and are reproduced here verbatim.
 *
 * Everything in this module is pure: no I/O, no clock, no network. The
 * functions that need those live in `upstream.mjs`.
 */

import { createHash } from 'node:crypto'

/** WorkBuddy region selected by the credential's login domain. */
export const REGION_CN = 'cn'
export const REGION_GLOBAL = 'global'

export const CN_CHAT_BASE = 'https://copilot.tencent.com'
export const CN_BILLING_BASE = 'https://www.codebuddy.cn'
export const GLOBAL_BASE = 'https://www.workbuddy.ai'

/**
 * The domain the international gateway expects in `X-Domain`.
 *
 * A fixed value rather than the signed-in account's own domain: the
 * international client declares it is talking to `www.workbuddy.ai` whichever
 * host issued its session, and the gateway rejects the request as illegal when
 * the declared domain disagrees.
 */
export const GLOBAL_DOMAIN = 'www.workbuddy.ai'

/** The chat path both realms serve. */
export const CHAT_PATH = '/v2/chat/completions'

/**
 * The international gateway's first-choice chat path.
 *
 * Tried before {@link CHAT_PATH} and abandoned on 404/405: the two deployments
 * route chat differently, so a single hard-coded path fails one of them.
 */
export const GLOBAL_CONSOLE_CHAT_PATH = '/console/chat/completions'

/** Shared CLI-form User-Agent for refresh and the CN catalog. */
export const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'

/** Client version carried by the attribution and billing headers. */
export const CLIENT_VERSION = '2.63.2'

/** Client name the upstream attributes usage to; the desktop product. */
export const WORKBUDDY_CLIENT_NAME = 'WorkBuddy'

export const ERROR_BODY_LIMIT = 4096

/** The concrete effort spellings WorkBuddy exposes on the wire. */
export const EFFORT_VALUES = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])

/** The system prompt injected when the international endpoint receives none. */
export const INTERNATIONAL_SYSTEM_PROMPT = 'You are a helpful assistant.'

/** Promotional badge keys the upstream tags carry, minus their color suffix. */
const BADGE_PREFIX = 'badge:'

/** Insufficient-credit markers, ASCII lowercase plus the original Chinese. */
const HARD_CREDIT_MARKERS = Object.freeze([
  'insufficient credit', 'no credit', 'credit exhausted', 'credits exhausted', 'out of credit',
  'quota exceeded', 'quota exhaust', 'payment required', 'credit not enough',
  'not enough credit',
  '积分不足', '额度不足', '余额不足', '积分用完', '额度用尽', '没有积分',
])

/**
 * Insufficient-credit markers precise enough to honour under a 429.
 *
 * The international deployment answers an exhausted balance with `429` carrying
 * `{"code":14018,"msg":"Credits exhausted."}`, so reading 429 as throttling
 * alone parks a terminal refusal as a retryable rate limit. The generic quota
 * phrases are deliberately absent: throttling bodies say "quota exceeded" too.
 */
const HARD_CREDIT_MARKERS_ON_429 = Object.freeze([
  '14018',
  'credit exhausted', 'credits exhausted', 'insufficient credit', 'no credit',
  'out of credit', 'credit not enough', 'not enough credit', 'payment required',
  '积分不足', '额度不足', '余额不足', '积分用完', '额度用尽', '没有积分',
])

/** Rate-limit markers that arrive without a 429 status. */
const SOFT_RATE_MARKERS = Object.freeze([
  'rate limit', 'rate-limiting', 'rate-limited', 'too many requests', 'too many',
  'usage limit', '请求过于频繁', '限流',
])

/** Session-invalidation markers that mean "sign in again". */
const SESSION_DEAD_MARKERS = Object.freeze(['Offline user session not found', '12153'])

/** Region for a login domain; an empty domain means CN. */
export function regionOf(domain) {
  const lowered = String(domain ?? '').trim().toLowerCase()
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return REGION_GLOBAL
  return REGION_CN
}

/**
 * The realm a credential belongs to.
 *
 * An explicit realm wins when it names the international deployment, while a
 * domain naming `workbuddy.ai` is international whatever the explicit realm
 * says. Anything else is CN.
 */
export function realmOf(credential) {
  if (credential?.region === REGION_GLOBAL) return REGION_GLOBAL
  return regionOf(credential?.domain ?? '')
}

/** Chat host for a realm. */
export function chatBase(region) {
  return region === REGION_GLOBAL ? GLOBAL_BASE : CN_CHAT_BASE
}

/** Billing host for a realm. */
export function billingBase(region) {
  return region === REGION_GLOBAL ? GLOBAL_BASE : CN_BILLING_BASE
}

/** Origin/Referer for a realm. */
export function originReferer(region) {
  return region === REGION_GLOBAL ? GLOBAL_BASE : CN_BILLING_BASE
}

/** The locale the upstream expects for a realm's requests. */
export function acceptLanguageFor(region) {
  return region === REGION_GLOBAL ? 'en-US' : 'zh-CN'
}

/**
 * Per-account device identifiers, derived from the uid.
 *
 * Stable across restarts and distinct per account, which is what the upstream
 * treats a device fingerprint as: a missing or drifting one lets it associate
 * several accounts as a single client.
 */
function accountStableHeaders(credential) {
  const uid = credential?.uid ?? ''
  if (uid === '') return {}
  return {
    'X-Machine-ID': deriveAccountStableId(uid, 'machine'),
    'X-Session-ID': deriveAccountStableId(uid, 'session'),
  }
}

/** One stable 36-hex identifier for an account and purpose. */
function deriveAccountStableId(uid, purpose) {
  return createHash('sha256').update(`wb2a:${purpose}:${uid}`).digest('hex').slice(0, 36)
}

/** Headers every upstream request shares. */
export function commonHeaders(credential, region) {
  return {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': originReferer(region),
    'Referer': `${originReferer(region)}/`,
    'User-Agent': CLIENT_UA,
    'X-CodeBuddy-Request': '1',
    'Accept-Language': acceptLanguageFor(region),
    ...accountStableHeaders(credential),
  }
}

/**
 * Chat request headers, including the X-No-* conventions the official CLI uses.
 *
 * `userAgent` carries the desktop identity for chat requests; when it is
 * absent the shared CLI-form UA applies. Refresh shares `commonHeaders` but
 * never this override, so the two paths cannot drift into each other.
 */
export function chatHeaders(credential, region, userAgent) {
  const international = region === REGION_GLOBAL
  return {
    ...commonHeaders(credential, region),
    ...userAgent === undefined ? {} : { 'User-Agent': userAgent },
    'Accept': 'application/json, text/event-stream',
    ...credential?.accessToken ? { Authorization: `Bearer ${credential.accessToken}` } : { 'X-No-Authorization': '1' },
    // 安全红线：chat 请求绝不携带 refresh token。
    ...credential?.uid ? { 'X-User-Id': credential.uid } : { 'X-No-User-Id': '1' },
    ...international
      ? { 'X-No-Enterprise-Id': '1', 'X-Domain': GLOBAL_DOMAIN }
      : {
          ...credential?.enterpriseId ? { 'X-Enterprise-Id': credential.enterpriseId } : { 'X-No-Enterprise-Id': '1' },
          ...credential?.domain ? { 'X-Domain': credential.domain } : { 'X-No-Department-Info': '1' },
        },
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': WORKBUDDY_CLIENT_NAME,
    'X-IDE-Type': WORKBUDDY_CLIENT_NAME,
    'X-IDE-Version': CLIENT_VERSION,
    'X-Product': WORKBUDDY_CLIENT_NAME,
  }
}

/** Refresh-endpoint headers; X-Refresh-Token appears here and nowhere else. */
export function refreshHeaders(credential, region) {
  const headers = {
    ...commonHeaders(credential, region),
    'X-Refresh-Token': credential?.refreshToken ?? '',
    'X-Auth-Refresh-Source': 'plugin',
  }
  if (credential?.enterpriseId) headers['X-Enterprise-Id'] = credential.enterpriseId
  return headers
}

/** Billing request headers. */
export function billingHeaders(credential, region) {
  const headers = {
    'Authorization': `Bearer ${credential?.accessToken ?? ''}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'X-CodeBuddy-Request': '1',
    'Accept-Language': acceptLanguageFor(region),
    'User-Agent': CLIENT_UA,
    ...accountStableHeaders(credential),
  }
  if (credential?.uid) headers['X-User-Id'] = credential.uid
  if (credential?.enterpriseId) {
    headers['X-Enterprise-Id'] = credential.enterpriseId
    headers['X-Tenant-Id'] = credential.enterpriseId
  }
  if (credential?.domain) headers['X-Domain'] = credential.domain
  return headers
}

/**
 * Normalize `reasoning_effort` to the upstream's vocabulary.
 *
 * The upstream validates the field against a fixed set and rejects everything
 * else with HTTP 400 / code 11133. The spellings that mean "no explicit
 * choice" (`default`, `auto`, `off`, `disabled`, `none`) are replaced with the
 * catalog's own default effort for that model; only when the catalog carries
 * none is the field dropped.
 */
export function normalizeReasoningEffort(body, defaultEffort) {
  const effort = body['reasoning_effort']
  const spellings = ['default', 'auto', 'off', 'disabled', 'none']
  if (!spellings.includes(effort)) return
  if (typeof defaultEffort === 'string' && defaultEffort.length > 0) body['reasoning_effort'] = defaultEffort
  else delete body['reasoning_effort']
}

/**
 * Translate the `max_completion_tokens` alias into the `max_tokens` field the
 * upstream actually reads.
 *
 * An explicit `max_tokens` wins and the alias is then dropped rather than
 * translated; a value that is not a positive integer is dropped without
 * translating.
 */
function translateMaxCompletionTokens(body) {
  const present = 'max_completion_tokens' in body
  const alias = body['max_completion_tokens']
  delete body['max_completion_tokens']
  if (!present || 'max_tokens' in body) return
  if (typeof alias === 'number' && Number.isInteger(alias) && alias > 0) body['max_tokens'] = alias
}

/** Rewrite `role: "developer"` messages to `role: "system"`. */
function normalizeDeveloperRole(body) {
  const messages = body['messages']
  if (!Array.isArray(messages)) return
  for (const message of messages) {
    if (!isObject(message)) continue
    if (message['role'] === 'developer') message['role'] = 'system'
  }
}

/** Rewrite OpenAI `tool_choice` spellings into the upstream's string form. */
function normalizeToolChoice(body) {
  const suppress = () => {
    delete body['tools']
    delete body['functions']
  }
  if (!('tool_choice' in body)) return
  const choice = body['tool_choice']
  if (typeof choice === 'string') {
    if (choice.trim().toLowerCase() === 'none') {
      delete body['tool_choice']
      suppress()
    }
    return
  }
  if (isObject(choice)) {
    const type = typeof choice['type'] === 'string' ? choice['type'].trim().toLowerCase() : ''
    if (type === 'none') {
      delete body['tool_choice']
      suppress()
    } else if (type === 'auto' || type === 'required') {
      body['tool_choice'] = type
    } else if (type === 'function') {
      const fn = isObject(choice['function']) ? choice['function'] : undefined
      let name = typeof fn?.['name'] === 'string' ? fn['name'] : ''
      if (name === '' && typeof choice['name'] === 'string') name = choice['name']
      name = name.trim()
      body['tool_choice'] = name !== '' ? name : 'auto'
    } else {
      delete body['tool_choice']
    }
    return
  }
  delete body['tool_choice']
}

/**
 * Normalize an OpenAI chat-completions body for the WorkBuddy upstream.
 *
 * Forces `stream: true` (the upstream rejects non-streaming), translates the
 * `max_completion_tokens` alias, defaults `stream_options`, flattens
 * `tool_choice`, rewrites `developer` messages as `system`, and drops the
 * provider-default reasoning levels and the OpenAI-only `store` field.
 */
export function prepareChatBody(source, options = {}) {
  let body
  try {
    body = JSON.parse(source)
  } catch {
    return source
  }
  if (!isObject(body)) return source
  body['stream'] = true
  translateMaxCompletionTokens(body)
  if (!('stream_options' in body)) body['stream_options'] = { include_usage: true }
  normalizeDeveloperRole(body)
  normalizeToolChoice(body)
  normalizeReasoningEffort(body, options.defaultEffort)
  // `store: false` is an OpenAI-only field: the WorkBuddy upstream rejects the
  // whole request with HTTP 400 / code 11133.
  delete body['store']
  return JSON.stringify(body)
}

/**
 * Apply the international endpoint's extra chat requirement: the first message
 * must be a system prompt. The same code (11128) means something else on the CN
 * endpoint, so the two are never branched on by code alone.
 */
export function prepareInternationalChatBody(source, options = {}) {
  const prepared = prepareChatBody(source, options)
  let body
  try {
    body = JSON.parse(prepared)
  } catch {
    return prepared
  }
  if (!isObject(body)) return prepared
  const messages = body['messages']
  if (!Array.isArray(messages)) return prepared
  const first = messages[0]
  if (isObject(first) && first['role'] === 'system') return prepared
  messages.unshift({ role: 'system', content: INTERNATIONAL_SYSTEM_PROMPT })
  return JSON.stringify(body)
}

/**
 * Add a `prompt_cache_key` to an outbound chat body.
 *
 * The key is derived from the account's uid and its conversation, so the same
 * conversation on the same account reuses the upstream's prefix cache while two
 * accounts can never collide on one key.
 */
export function withPromptCacheKey(source, uid) {
  let body
  try {
    body = JSON.parse(source)
  } catch {
    return source
  }
  if (!isObject(body)) return source
  const existing = body['prompt_cache_key']
  if (typeof existing === 'string' && existing !== '') return source
  const conversation = typeof body['conversation_id'] === 'string' && body['conversation_id'] !== ''
    ? body['conversation_id']
    : typeof body['conversationId'] === 'string' && body['conversationId'] !== ''
      ? body['conversationId']
      : ''
  body['prompt_cache_key'] = buildPromptCacheKey(uid, conversation)
  return JSON.stringify(body)
}

/** The stable `wb2a-<uid8>-<conversationHash>` cache key for one account. */
function buildPromptCacheKey(uid, conversation) {
  const accountSegment = uid === '' ? '-' : uid.slice(0, 8)
  const conversationHash = createHash('sha256')
    .update(`${uid}|${conversation}`)
    .digest('hex')
    .slice(0, 32)
  return `wb2a-${accountSegment}-${conversationHash}`
}

/**
 * Reduce an upstream credits string to its language-neutral display form.
 *
 * The upstream is inconsistent: some rows report a bare multiplier (`x0.79`)
 * and others append a unit word (`x0.79 credits`), and the unit word would pin
 * the display to English.
 */
export function normalizeCredits(credits) {
  if (credits === undefined || credits === null) return undefined
  const trimmed = String(credits).trim()
  if (trimmed === '') return undefined
  if (/^credits?$/iu.test(trimmed)) return undefined
  const bare = trimmed.replace(/\s+credits?$/iu, '').trim()
  return bare === '' ? undefined : bare
}

/** The numeric multiplier a credits string carries, or undefined. */
export function creditsMultiplier(credits) {
  const bare = normalizeCredits(credits)
  if (bare === undefined) return undefined
  const value = Number(bare.replace(/^x/iu, ''))
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Classify an upstream failure from its HTTP status and body excerpt.
 *
 * Order is load-bearing: a hard credit refusal is terminal for the account,
 * session death follows, 429 consults its own short list first, and the
 * phrase lists then catch what the status alone does not report.
 */
export function classifyUpstreamError(status, body) {
  const text = String(body ?? '')
  const lower = text.toLowerCase()
  if (status === 402) return 'hard_credit'
  for (const marker of SESSION_DEAD_MARKERS) {
    if (text.includes(marker)) return 'session_dead'
  }
  if (status === 429) {
    for (const marker of HARD_CREDIT_MARKERS_ON_429) {
      if (lower.includes(marker.toLowerCase()) || text.includes(marker)) return 'hard_credit'
    }
    return 'soft_rate'
  }
  for (const marker of HARD_CREDIT_MARKERS) {
    if (lower.includes(marker.toLowerCase()) || text.includes(marker)) return 'hard_credit'
  }
  for (const marker of SOFT_RATE_MARKERS) {
    if (lower.includes(marker.toLowerCase()) || text.includes(marker)) return 'soft_rate'
  }
  if (status === 404) return 'not_found'
  if (status >= 500) return 'server'
  return 'client'
}

/**
 * Whether a 403 body is an interception page rather than an API refusal.
 *
 * A WAF block page is HTML, while this API's own refusals are JSON envelopes.
 */
export function isInterceptionPage(body) {
  const head = String(body ?? '').slice(0, 2048).toLowerCase()
  return head.includes('<html') || head.includes('<!doctype html')
}

/**
 * Whether a failed request should be retried against the next candidate path.
 *
 * Deliberately narrow: 404/405 (the route is not served here) and a 403 whose
 * body is a WAF block page. A fall-through doubles the upstream request count
 * for that message, so it is never spent on an account-level refusal.
 */
export function pathFallbackStatus(status, body) {
  if (status === 404 || status === 405) return true
  if (status === 403 && body !== undefined) return isInterceptionPage(body)
  return false
}

/** The chat paths to try, in order, for a realm. */
export function chatPaths(region) {
  return region === REGION_GLOBAL ? [GLOBAL_CONSOLE_CHAT_PATH, CHAT_PATH] : [CHAT_PATH]
}

/**
 * The personal billing paths to try, in order, for a realm.
 *
 * The international deployment serves the meter without the `/v2` prefix and
 * 404s on the shared one.
 */
export function billingMeterPaths(region) {
  const withVersion = '/v2/billing/meter/get-user-resource'
  const withoutVersion = '/billing/meter/get-user-resource'
  return region === REGION_GLOBAL ? [withoutVersion, withVersion] : [withVersion]
}

/** Whether a value is a plain object. */
export function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value is a finite positive number. */
export function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** Parse the upstream `reasoning` object into the reasoning metadata. */
export function resolveUpstreamReasoning(wrapped) {
  const supports = wrapped['supportsReasoning'] === true
  const onlyReasoning = wrapped['onlyReasoning'] === true
  const rawReasoning = wrapped['reasoning']
  let supportedEfforts
  let defaultEffort
  let canDisableThinking = true
  if (isObject(rawReasoning)) {
    const rawEfforts = rawReasoning['supportedEfforts']
    if (Array.isArray(rawEfforts)) {
      const efforts = rawEfforts.filter(value => typeof value === 'string' && EFFORT_VALUES.includes(value))
      if (efforts.length > 0) supportedEfforts = efforts
    }
    if (typeof rawReasoning['defaultEffort'] === 'string' && EFFORT_VALUES.includes(rawReasoning['defaultEffort'])) {
      defaultEffort = rawReasoning['defaultEffort']
    } else if (typeof rawReasoning['effort'] === 'string' && EFFORT_VALUES.includes(rawReasoning['effort'])) {
      defaultEffort = rawReasoning['effort']
    }
    // Only an explicit `canDisableThinking: true` offers "thinking off"; older
    // rows omit the field and several of them reject `off` on the wire.
    canDisableThinking = rawReasoning['canDisableThinking'] === true
  }
  return {
    reasoning: {
      supports,
      onlyReasoning,
      ...supportedEfforts === undefined ? {} : { supportedEfforts },
      ...defaultEffort === undefined ? {} : { defaultEffort },
      canDisableThinking,
    },
  }
}

/** Parse the upstream `tags` / `credits` fields into billing metadata. */
export function resolveUpstreamBilling(wrapped) {
  const rawCredits = wrapped['credits']
  const credits = typeof rawCredits === 'string' && rawCredits.trim() !== '' ? rawCredits.trim() : undefined
  const badges = []
  if (Array.isArray(wrapped['tags'])) {
    for (const tag of wrapped['tags']) {
      if (typeof tag !== 'string') continue
      if (!tag.toLowerCase().startsWith(BADGE_PREFIX)) continue
      const label = tag.slice(BADGE_PREFIX.length).split(':')[0] ?? tag.slice(BADGE_PREFIX.length)
      if (label !== '') badges.push(label)
    }
  }
  const free = credits !== undefined && /^x?0\.0+$/u.test(credits)
  return {
    billing: {
      ...credits === undefined ? {} : { credits },
      ...badges.length === 0 ? {} : { badges },
      free,
    },
  }
}

/** Extract the promotions covering `model` from the `modelPromotions` array. */
export function parsePromotions(value, model) {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    if (!isObject(item) || item['enabled'] !== true) return []
    const modelIds = item['modelIds']
    if (!Array.isArray(modelIds) || !modelIds.includes(model)) return []
    const schedule = item['schedule']
    const discount = item['discount']
    const badge = item['badge']
    if (!isObject(schedule) || !isObject(discount) || !isObject(badge)) return []
    // Only a replacement discount has an unambiguous display rule.
    if (discount['displayMode'] !== 'replace') return []
    const start = typeof schedule['validFrom'] === 'string' ? Date.parse(schedule['validFrom']) : Number.NaN
    const end = typeof schedule['validUntil'] === 'string' ? Date.parse(schedule['validUntil']) : Number.NaN
    const factor = discount['factor']
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return []
    if (typeof factor !== 'number' || !Number.isFinite(factor) || factor < 0) return []
    return [{
      start,
      end,
      factor,
      label: typeof badge['label'] === 'string' ? badge['label'] : '',
      priority: typeof item['priority'] === 'number' && Number.isFinite(item['priority']) ? item['priority'] : 0,
    }]
  })
}

/** Parse either response shape after its envelope has been checked. */
export function parseModelCatalog(data, international = false) {
  const rawModels = Array.isArray(data['models']) ? data['models'] : []
  const agents = Array.isArray(data['agents']) ? data['agents'] : []
  let cliIds
  for (const agent of agents) {
    if (isObject(agent) && agent['name'] === 'cli' && Array.isArray(agent['models'])) {
      cliIds = agent['models'].filter(id => typeof id === 'string')
      break
    }
  }
  if (cliIds === undefined || cliIds.length === 0) {
    throw new Error('workbuddy model catalog lists no cli agent models')
  }
  const byId = new Map()
  for (const model of rawModels) {
    if (!isObject(model)) continue
    const id = typeof model['id'] === 'string' ? model['id'] : ''
    if (id === '' || model['disabled'] === true) continue
    const input = typeof model['maxInputTokens'] === 'number' ? model['maxInputTokens'] : 0
    const output = typeof model['maxOutputTokens'] === 'number' ? model['maxOutputTokens'] : 0
    if (input <= 0 || output <= 0) continue
    const declaredDefault = international && isObject(model['contextWindow']) && positive(model['contextWindow']['defaultLength'])
      ? model['contextWindow']['defaultLength'] : undefined
    byId.set(id, {
      id,
      name: typeof model['name'] === 'string' && model['name'] !== '' ? model['name'] : id,
      contextWindow: declaredDefault ?? input,
      ...international ? {
        ...declaredDefault === undefined ? {} : { defaultContextWindow: declaredDefault },
        maxInputTokens: input,
        supportedContextWindows: isObject(model['contextWindow']) && Array.isArray(model['contextWindow']['supportedLengths'])
          ? model['contextWindow']['supportedLengths'].filter(positive) : [],
        promotions: parsePromotions(data['modelPromotions'], id),
      } : {},
      maxTokens: output,
      supportsImages: model['supportsImages'] === true && model['disabledMultimodal'] !== true,
      ...resolveUpstreamReasoning(model),
      ...resolveUpstreamBilling(model),
    })
  }
  const models = cliIds.map(id => byId.get(id)).filter(model => model !== undefined)
  if (models.length === 0) throw new Error('workbuddy model catalog resolved to an empty list')
  return models
}

/**
 * Re-evaluate a model's promotion against the current time.
 *
 * Promotions are time-boxed and the catalog is cached, so the badge and the
 * rate are re-derived on every read: an ended promotion stops claiming a
 * discount instead of freezing in the catalog's lifetime.
 */
export function modelWithCurrentPromotion(model, now = Date.now()) {
  if (!model.promotions || model.promotions.length === 0) return model
  const promotion = [...model.promotions]
    .sort((a, b) => b.priority - a.priority)
    .find(candidate => now >= candidate.start && now < candidate.end)
  if (promotion === undefined) {
    const derivedFromPromotion = model.billing?.free === true
      || (model.billing?.badges?.length ?? 0) > 0
      || model.promotions.some(candidate => candidate.factor !== 1)
    if (!derivedFromPromotion) return model
    const staleRate = normalizeCredits(model.billing?.credits)
    const expiredLabels = [...new Set(model.promotions.map(candidate => candidate.label).filter(label => label !== undefined && label !== ''))]
    return {
      ...model,
      billing: {
        free: false,
        rateUnknown: true,
        ...staleRate === undefined ? {} : { credits: staleRate },
        ...expiredLabels.length === 0 ? {} : { expiredPromotions: expiredLabels },
      },
    }
  }
  const rate = normalizeCredits(model.billing?.credits)
  const original = rate !== undefined && rate.startsWith('x') ? Number(rate.slice(1)) : Number.NaN
  if (promotion.factor !== 0 && !Number.isFinite(original)) return model
  const value = promotion.factor === 0 ? 0 : original * promotion.factor
  return {
    ...model,
    billing: {
      ...model.billing,
      credits: `x${value.toFixed(2)}`,
      free: value === 0,
      badges: [
        ...(model.billing?.badges ?? []),
        ...promotion.label === '' ? [] : [promotion.label],
      ],
    },
  }
}
