/**
 * WorkBuddy upstream client: chat streaming, token refresh, model catalog and
 * credit balance.
 *
 * Ported from masknull/dsh-workbuddy-connect (MIT), whose wire behaviour was
 * itself ported from Sliverkiss/workbuddy2api (MIT).
 *
 * The chat path is the interesting one: the host's OpenAI-compatible client
 * hands this module a URL and a body, and the body has to be rewritten for the
 * upstream's dialect (streaming only, `max_tokens`, `system` instead of
 * `developer`, no `store`, a `prompt_cache_key`) while the headers carry the
 * identity the gateway insists on.
 */

import {
  CN_BILLING_BASE,
  REGION_GLOBAL,
  billingBase,
  billingHeaders,
  billingMeterPaths,
  chatBase,
  chatHeaders,
  chatPaths,
  classifyUpstreamError,
  isObject,
  parseModelCatalog,
  pathFallbackStatus,
  prepareChatBody,
  prepareInternationalChatBody,
  realmOf,
  refreshHeaders,
  withPromptCacheKey,
  ERROR_BODY_LIMIT,
  CLIENT_UA,
} from './protocol.mjs'
import { appUserAgent, chatUserAgent, fallbackChatIdentity, resolveAppVersion, resolveChatIdentity } from './identity.mjs'

/** JSON endpoints give up after this long. */
const JSON_TIMEOUT_MS = 30_000

/** Display name for the single synthetic row the enterprise endpoint produces. */
const ENTERPRISE_PACKAGE_NAME = 'enterprise'

/** One JSON-envelope response from the upstream, already unwrapped. */
async function readEnvelope(response) {
  const text = await response.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`workbuddy upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`)
  }
  if (!isObject(parsed)) {
    throw new Error(`workbuddy upstream returned an unexpected document (http ${response.status})`)
  }
  return {
    code: typeof parsed['code'] === 'number' ? parsed['code'] : 0,
    msg: typeof parsed['msg'] === 'string' ? parsed['msg'] : '',
    data: 'data' in parsed ? parsed['data'] : undefined,
    document: parsed,
  }
}

/** Fail an envelope whose business code is non-zero, classified like HTTP errors. */
function envelopeError(status, envelope) {
  const kind = classifyUpstreamError(status, envelope.msg)
  return new Error(`workbuddy upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`)
}

/** Headers of an incoming request, as a plain object. */
function headersToObject(headers) {
  if (headers === undefined || headers === null) return {}
  if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
    const result = {}
    headers.forEach((value, key) => { result[key] = value })
    return result
  }
  if (Array.isArray(headers)) return Object.fromEntries(headers)
  return { ...headers }
}

/** The upstream client. One instance serves the whole extension. */
export class WorkBuddyUpstream {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  /**
   * The chat User-Agent for a region.
   *
   * Identity resolution must never block a message: any failure degrades to
   * the desktop fallback form, never to the legacy CLI UA.
   */
  async chatUserAgent(region) {
    try {
      return chatUserAgent(await resolveChatIdentity(region), region)
    } catch {
      return chatUserAgent(fallbackChatIdentity(region), region)
    }
  }

  /**
   * Perform one chat request against the upstream.
   *
   * The host's URL is ignored: the upstream's chat path depends on the realm
   * and on which deployment serves it, so the path list is this module's.
   * The candidate list is walked until one answers; a failure only falls
   * through when it means "this spelling is unusable here" (404/405, or a WAF
   * block page on 403), never when it means "this account is unhappy".
   */
  async chatRequest({ credential, region, model, input, init }) {
    // A cancelled message never reaches the upstream: the caller already gave
    // up, and a request spent on it would burn the account's credit.
    if (init?.signal?.aborted === true) throw new Error('workbuddy chat aborted')
    const userAgent = await this.chatUserAgent(region)
    const hostHeaders = headersToObject(init?.headers)
    const rawBody = typeof init?.body === 'string' ? init.body : undefined
    const defaultEffort = model?.reasoning?.defaultEffort
    const candidates = chatPaths(region)
    let lastFailure
    for (let index = 0; index < candidates.length; index += 1) {
      const path = candidates[index]
      const target = chatBase(region) + path
      let body = rawBody
      if (body !== undefined) {
        const prepared = region === REGION_GLOBAL
          ? prepareInternationalChatBody(body, { defaultEffort })
          : prepareChatBody(body, { defaultEffort })
        body = withPromptCacheKey(prepared, credential?.uid ?? '')
      }
      const headers = { ...hostHeaders, ...chatHeaders(credential, region, userAgent) }
      let response
      try {
        response = await this.fetchImpl(target, {
          ...init,
          method: 'POST',
          headers,
          ...body === undefined ? {} : { body },
        })
      } catch (error) {
        // A transport failure on one spelling says nothing about the other, but
        // a caller-initiated abort must not be retried against the next path.
        if (init?.signal?.aborted === true) throw error
        lastFailure = { status: 0, text: `transport error: ${String(error)}` }
        continue
      }
      if (response.ok) return response
      const remaining = index < candidates.length - 1
      if (remaining) {
        const excerpt = await response.clone().text().catch(() => '')
        if (pathFallbackStatus(response.status, excerpt.slice(0, ERROR_BODY_LIMIT))) {
          lastFailure = { status: response.status, text: excerpt.slice(0, ERROR_BODY_LIMIT) }
          continue
        }
      }
      return response
    }
    const failure = lastFailure ?? { status: 0, text: 'no chat endpoint answered' }
    const error = new Error(`workbuddy chat failed (http ${failure.status}): ${failure.text.slice(0, 200)}`)
    error['status'] = failure.status
    error['body'] = failure.text
    throw error
  }

  /** POST the token-refresh endpoint; the caller merges the outcome. */
  async refreshToken(credential) {
    const region = realmOf(credential)
    const response = await this.fetchImpl(`${chatBase(region)}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers: refreshHeaders(credential, region),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = isObject(envelope.data) ? envelope.data : {}
    const accessToken = typeof data['accessToken'] === 'string' ? data['accessToken'] : ''
    if (accessToken === '') throw new Error('workbuddy token refresh returned no accessToken; sign in again')
    const outcome = { accessToken }
    if (typeof data['refreshToken'] === 'string' && data['refreshToken'] !== '') outcome.refreshToken = data['refreshToken']
    if (typeof data['expiresIn'] === 'number' && data['expiresIn'] > 0) outcome.expiresInSec = data['expiresIn']
    if (typeof data['domain'] === 'string' && data['domain'] !== '') outcome.domain = data['domain']
    return outcome
  }

  /**
   * GET the model catalog.
   *
   * Two upstream documents feed this, one per realm: the CN endpoint serves
   * `/console/enterprises/personal/models` (the document the official CLI
   * consumes), while the international deployment serves `/v3/config` (the
   * product document the App's main process fetches, which the gateway splits
   * by User-Agent).
   */
  async fetchModels(credential, signal) {
    const region = realmOf(credential)
    const appVersion = region === REGION_GLOBAL ? await resolveAppVersion() : undefined
    const response = await this.fetchImpl(
      `${chatBase(region)}${region === REGION_GLOBAL ? '/v3/config' : '/console/enterprises/personal/models'}`,
      {
        headers: {
          Authorization: `Bearer ${credential.accessToken}`,
          Accept: 'application/json',
          Origin: region === REGION_GLOBAL ? 'https://www.workbuddy.ai' : CN_BILLING_BASE,
          Referer: `${region === REGION_GLOBAL ? 'https://www.workbuddy.ai' : CN_BILLING_BASE}/`,
          ...region === REGION_GLOBAL ? { 'X-Requested-With': 'XMLHttpRequest', 'X-Product': 'SaaS' } : {},
          'User-Agent': appVersion === undefined ? CLIENT_UA : appUserAgent(appVersion.version),
        },
        signal: signal === undefined
          ? AbortSignal.timeout(JSON_TIMEOUT_MS)
          : AbortSignal.any([signal, AbortSignal.timeout(JSON_TIMEOUT_MS)]),
      },
    )
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    // Two catalog shapes share this path: the CN endpoint always answers with
    // the `{code,msg,data}` wrapper, while `/v3/config` has also been observed
    // answering with the product document bare at the top level.
    const data = isObject(envelope.data) ? envelope.data
      : 'models' in envelope.document || 'agents' in envelope.document ? envelope.document
      : {}
    return parseModelCatalog(data, region === REGION_GLOBAL)
  }

  /**
   * POST the billing endpoint for the aggregated remaining credit.
   *
   * A CN enterprise account (`enterpriseId` non-empty) asks the enterprise
   * endpoint, which answers with a single cycle quota; the personal endpoint
   * serves these accounts an empty list, which would read as "0 credit" — a
   * wrong number rather than a visible failure. The region gate is load-bearing:
   * the enterprise endpoint is unverified for the global region.
   */
  async fetchCredits(credential) {
    const region = realmOf(credential)
    if (region !== REGION_GLOBAL && credential.enterpriseId) return await this.fetchEnterpriseCredits(credential)
    const now = new Date()
    const format = (date) => [
      date.getFullYear().toString().padStart(4, '0'),
      (date.getMonth() + 1).toString().padStart(2, '0'),
      date.getDate().toString().padStart(2, '0'),
    ].join('-') + ' ' + [
      date.getHours().toString().padStart(2, '0'),
      date.getMinutes().toString().padStart(2, '0'),
      date.getSeconds().toString().padStart(2, '0'),
    ].join(':')
    const body = JSON.stringify({
      PageNumber: 1,
      PageSize: 100,
      ProductCode: 'p_tcaca',
      Status: [0, 3],
      PackageEndTimeRangeBegin: format(now),
      PackageEndTimeRangeEnd: format(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000)),
    })
    let response
    let lastStatus = 0
    for (const path of billingMeterPaths(region)) {
      const attempt = await this.fetchImpl(`${billingBase(region)}${path}`, {
        method: 'POST',
        headers: billingHeaders(credential, region),
        body,
        signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
      })
      lastStatus = attempt.status
      if (attempt.ok || !pathFallbackStatus(attempt.status)) {
        response = attempt
        break
      }
    }
    if (response === undefined) throw new Error(`workbuddy billing endpoint unavailable (http ${lastStatus})`)
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const wrapper = isObject(envelope.data) ? envelope.data : {}
    const data = isObject(wrapper['Response']) ? wrapper['Response'] : {}
    const inner = isObject(data['Data']) ? data['Data'] : {}
    const rawAccounts = Array.isArray(inner['Accounts']) ? inner['Accounts'] : []
    const accounts = []
    let total = 0
    let totalSize = 0
    for (const raw of rawAccounts) {
      if (!isObject(raw)) continue
      const numberField = (key) => (typeof raw[key] === 'number' ? raw[key] : 0)
      const size = numberField('CycleCapacitySize')
      const cycleRemain = numberField('CycleCapacityRemain')
      const cycleUsed = numberField('CycleCapacityUsed')
      const capacityRemain = numberField('CapacityRemain')
      let remain
      if (size > 0) remain = cycleRemain
      else if (cycleRemain > 0 || cycleUsed > 0) remain = cycleRemain
      else remain = capacityRemain
      if (remain < 0) remain = 0
      total += remain
      totalSize += size > 0 ? size : numberField('CapacitySize')
      accounts.push({
        packageName: typeof raw['PackageName'] === 'string' ? raw['PackageName'] : '(unnamed)',
        remain,
        size: size > 0 ? size : numberField('CapacitySize'),
        ...packageEndTimeOf(raw),
      })
    }
    // TotalDosage acts as a FLOOR for the summed size: consumed credit cannot
    // exceed the total dosage, so an upstream-reported dosage above the
    // package sum wins.
    const dosage = typeof inner['TotalDosage'] === 'number' ? inner['TotalDosage'] : 0
    if (dosage > totalSize) totalSize = dosage
    return { total, accounts, ...(totalSize > 0 ? { totalSize } : {}) }
  }

  /**
   * CN enterprise credit read: a single cycle quota instead of a package list.
   *
   * A body carrying no recognisable quota field is a hard error rather than a
   * zero: rendering "0" for "we did not understand the answer" is how a wrong
   * number stays invisible.
   */
  async fetchEnterpriseCredits(credential) {
    const response = await this.fetchImpl(`${CN_BILLING_BASE}/v2/billing/meter/get-enterprise-user-usage`, {
      method: 'POST',
      headers: billingHeaders(credential, 'cn'),
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const sources = []
    for (const candidate of [envelope.data, envelope.document]) {
      if (!isObject(candidate)) continue
      if (isObject(candidate['data'])) sources.push(candidate['data'])
      sources.push(candidate)
    }
    const numberAt = (source, key) => (typeof source[key] === 'number' ? source[key] : undefined)
    let limit
    let used
    let resetTime
    for (const source of sources) {
      const candidate = numberAt(source, 'limitNum') ?? numberAt(source, 'limit_num')
      if (candidate === undefined) continue
      limit = candidate
      used = numberAt(source, 'credit') ?? numberAt(source, 'used_num')
      if (typeof source['cycleResetTime'] === 'string' && source['cycleResetTime'] !== '') resetTime = source['cycleResetTime']
      break
    }
    if (limit === undefined) {
      throw new Error('workbuddy enterprise billing response carried no recognised quota field (expected limitNum/limit_num + credit/used_num)')
    }
    // `-1` is the upstream's "no cap" marker, not a balance.
    if (limit === -1) {
      return {
        total: 0,
        accounts: [{ packageName: ENTERPRISE_PACKAGE_NAME, remain: 0, size: 0, unlimited: true }],
        unlimited: true,
        ...resetTime === undefined ? {} : { cycleResetTime: resetTime },
      }
    }
    if (used === undefined) {
      throw new Error('workbuddy enterprise billing response carried a quota limit but no recognised usage field')
    }
    const remain = Math.max(0, limit - used)
    return {
      total: remain,
      accounts: [{ packageName: ENTERPRISE_PACKAGE_NAME, remain, size: limit }],
      ...resetTime === undefined ? {} : { cycleResetTime: resetTime },
    }
  }
}

/**
 * The expiry of one credit package, verbatim from the upstream.
 *
 * The personal meter serves no `PackageEndTime`; the cycle cutoff is
 * `CycleEndTime`, with `ExpiredTime` as the fallback for packages that carry
 * an absolute expiry instead of a cycle one. Absent → the field is omitted,
 * never guessed into a date.
 */
function packageEndTimeOf(account) {
  for (const key of ['CycleEndTime', 'ExpiredTime']) {
    const value = account[key]
    if (typeof value === 'string' && value !== '') return { packageEndTime: value }
    if (typeof value === 'number' && value > 0) {
      return { packageEndTime: new Date(value).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' ') }
    }
  }
  return {}
}
