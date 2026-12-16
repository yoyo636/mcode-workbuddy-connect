/**
 * The tools of the WorkBuddy MCP server.
 *
 * Kept apart from the JSON-RPC plumbing so the behaviour can be tested
 * without a stdio conversation: the server is a thin shell over this module.
 *
 * The server owns the credential both halves of the integration share: the
 * model access extension reads it from the shared store, so a sign-in here
 * also makes the models available there.
 */

import { WorkBuddyUpstream } from './upstream.mjs'
import { WorkBuddyLoginClient } from './login.mjs'
import { WorkBuddyCheckInService, getUtc8DateString, isDue } from './checkin.mjs'
import { probeModel } from './probe.mjs'
import { needsRefresh, payloadAfterRefresh, parseCredentialDocument, payloadFromLogin, resolveRegion } from './credential.mjs'
import { FALLBACK_WORKBUDDY_AI_MODELS, FALLBACK_WORKBUDDY_MODELS, toModelEntry } from './catalog.mjs'
import { chatBase, chatHeaders, realmOf } from './protocol.mjs'
import { normalizeCredits } from './protocol.mjs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { WorkBuddyProxy, proxyHealthy } from './proxy.mjs'
import { buildProviderEntry, writeProvider, configPath } from './provider-config.mjs'
import * as store from './store.mjs'

/** The realms this server serves. */
export const REGIONS = { workbuddy: 'cn', 'workbuddy-ai': 'global' }

/** The tools the server advertises. */
export const TOOLS = [
  { name: 'status', description: '账号状态、剩余积分、套餐到期、签到状态。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'models', description: '模型清单：倍率、上下文、推理档位、是否启用。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'set_model_enabled', description: '启用或关闭一个模型。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' }, modelId: { type: 'string' }, enabled: { type: 'boolean' } }, required: ['modelId', 'enabled'] } },
  { name: 'set_models_enabled', description: '批量启用或关闭模型（不传 modelId 则全部）。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' }, enabled: { type: 'boolean' }, modelIds: { type: 'array', items: { type: 'string' } } }, required: ['enabled'] } },
  { name: 'probe_effort', description: '检测一个模型可用的推理档位（会发送少量请求，可能消耗积分）。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' }, modelId: { type: 'string' } }, required: ['modelId'] } },
  { name: 'probe_all', description: '检测所有尚未声明档位的模型（会发送少量请求，可能消耗积分）。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'checkin_now', description: '立即执行今日签到。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'checkin_log', description: '签到流水。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' }, limit: { type: 'number' } } } },
  { name: 'checkin_settings', description: '读取或设置每日自动签到（enabled / hour / minute，UTC+8）。', inputSchema: { type: 'object', properties: { enabled: { type: 'boolean' }, hour: { type: 'number' }, minute: { type: 'number' } } } },
  { name: 'signin_start', description: '开始浏览器登录，返回需要打开的授权地址。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'signin_finish', description: '浏览器授权完成后调用，取回凭据。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' }, state: { type: 'string' } }, required: ['state'] } },
  { name: 'signin_import', description: '导入已有的 workbuddy.json 凭据。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' }, document: { type: 'string' } }, required: ['document'] } },
  { name: 'logout', description: '退出登录并删除该版本的凭据。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'proxy_status', description: '本地代理（给 MiniMax Code 直接用的 OpenAI 兼容端点）的状态。', inputSchema: { type: 'object' } },
  { name: 'sync_provider', description: '把 WorkBuddy 写进 MiniMax Code 的 config.yaml（自定义 provider），让模型出现在模型选择器里。', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
]

const upstream = new WorkBuddyUpstream()
const loginClient = new WorkBuddyLoginClient()
const checkinService = new WorkBuddyCheckInService()

/** The sign-in attempts in flight, keyed by their state. */
const attempts = new Map()

/** The local proxies, one per realm. */
const proxies = new Map()

/** The provider id each realm uses in the host's configuration. */
const PROVIDER_IDS = { workbuddy: 'workbuddy', 'workbuddy-ai': 'workbuddy-ai' }

/**
 * The local proxy of one realm, started on first use.
 *
 * The proxy is what lets the host talk to WorkBuddy without the model access
 * extension: MiniMax Code speaks OpenAI-compatible HTTP to any base URL, and
 * this is one.
 */
async function ensureProxy(realm) {
  let proxy = proxies.get(realm)
  if (proxy === undefined) {
    proxy = new WorkBuddyProxy({ upstream, providerId: realm })
    proxies.set(realm, proxy)
  }
  if (proxy.server === undefined) await proxy.start()
  return proxy
}

/** The path of the daemon script inside this package. */
function daemonPath() {
  const here = dirname(fileURLToPath(import.meta.url))
  return join(here, 'proxy-daemon.mjs')
}

/**
 * Start the daemon when nothing serves the port yet.
 *
 * The daemon outlives this process: the host closes a plugin's MCP server
 * with its own lifecycle, and a provider whose base URL points at a dead port
 * fails every request.
 */
function ensureDaemon(realm) {
  const proxy = proxies.get(realm)
  if (proxy === undefined) return
  void (async () => {
    try {
      const port = proxy.port > 0 ? proxy.port : await proxy.resolvePort()
      if (await proxyHealthy(port)) return
      const child = spawn(process.execPath, [daemonPath(), realm], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
      })
      child.unref()
    } catch {
      // The proxy inside this process remains the fallback.
    }
  })()
}

/** The display name of one upstream model: its name with the rate. */
function displayName(model) {
  const rate = normalizeCredits(model.billing?.credits)
  if (model.billing?.rateUnknown === true) return `${model.name} · 价格未知`
  return rate === undefined ? model.name : `${model.name} · ${rate}`
}

/**
 * Write this realm's provider entry into the host's configuration.
 *
 * The model table is the live catalog, so the host's model picker shows the
 * upstream's models with their rates, windows and thinking levels.
 */
async function syncProviderFor(realm) {
  const proxy = await ensureProxy(realm)
  const models = await proxy.catalog()
  const entry = buildProviderEntry({
    baseUrl: proxy.baseUrl(),
    apiKey: 'local-workbuddy',
    models: models.map(model => ({
      id: model.id,
      name: displayName(model),
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      supportsImages: model.supportsImages,
      reasoningLevels: model.reasoning?.supportedEfforts ?? [],
      defaultEffort: model.reasoning?.defaultEffort,
    })),
  })
  const written = await writeProvider({ id: PROVIDER_IDS[realm], entry })
  return {
    providerId: PROVIDER_IDS[realm],
    realm,
    baseUrl: proxy.baseUrl(),
    models: entry.models === undefined ? 0 : Object.keys(entry.models).length,
    changed: written.changed,
    configPath: written.path,
  }
}

/** The credential of one realm, refreshed when it is about to expire. */
async function credentialFor(providerId) {
  const payload = await store.readCredential(providerId)
  if (payload === undefined) return undefined
  if (!needsRefresh(payload)) return payload
  if (!payload.refreshToken) return payload
  const outcome = await upstream.refreshToken(payload)
  const refreshed = payloadAfterRefresh(payload, outcome)
  await store.writeCredential(providerId, refreshed)
  return refreshed
}

/** The catalog of one realm, from the upstream or from the static roster. */
async function catalogFor(providerId, payload) {
  const region = REGIONS[providerId]
  try {
    const models = await upstream.fetchModels(payload)
    await store.writeCatalog(providerId, { fetchedAt: Date.now(), source: 'upstream', models })
    return models
  } catch {
    const fallback = region === 'global' ? FALLBACK_WORKBUDDY_AI_MODELS : FALLBACK_WORKBUDDY_MODELS
    await store.writeCatalog(providerId, { fetchedAt: Date.now(), source: 'fallback', models: fallback })
    return fallback
  }
}

/** The account summary of one realm. */
async function statusOf(providerId) {
  const payload = await store.readCredential(providerId)
  const settings = await store.readSettings()
  const log = await store.readCheckinLog(providerId)
  const today = getUtc8DateString()
  const last = log.find(entry => entry.date === today)
  const base = {
    providerId,
    signedIn: payload !== undefined,
    nickname: payload?.nickname ?? '',
    uid: payload?.uid ?? '',
    domain: payload?.domain ?? '',
    region: payload === undefined ? REGIONS[providerId] : resolveRegion(payload.region, payload.domain ?? ''),
    expiresAt: payload?.expiresAt ?? 0,
    checkin: {
      enabled: settings.checkin.enabled,
      hour: settings.checkin.hour,
      minute: settings.checkin.minute,
      today: last?.status ?? 'pending',
      amount: last?.amount ?? 0,
    },
    models: { disabled: settings.disabledModels[providerId] ?? [] },
  }
  if (payload === undefined) return { ...base, credits: undefined }
  try {
    const credits = await upstream.fetchCredits(payload)
    return {
      ...base,
      credits: {
        total: credits.total,
        totalSize: credits.totalSize ?? 0,
        unlimited: credits.unlimited === true,
        cycleResetTime: credits.cycleResetTime ?? '',
        packages: (credits.accounts ?? []).map(account => ({
          name: account.packageName,
          remain: account.remain,
          size: account.size,
          unlimited: account.unlimited === true,
          endTime: account.packageEndTime ?? '',
        })),
      },
    }
  } catch (error) {
    return { ...base, credits: undefined, creditsError: error instanceof Error ? error.message : String(error) }
  }
}

/** The model list of one realm, with the switches and the detections. */
async function modelsOf(providerId) {
  const payload = await store.readCredential(providerId)
  const disabled = new Set((await store.readSettings()).disabledModels[providerId] ?? [])
  const records = await store.readProbeRecords()
  const models = payload === undefined
    ? (REGIONS[providerId] === 'global' ? FALLBACK_WORKBUDDY_AI_MODELS : FALLBACK_WORKBUDDY_MODELS)
    : await catalogFor(providerId, payload)
  return models.map(model => {
    const entry = toModelEntry(model, records[model.id])
    const record = records[model.id]
    return {
      id: model.id,
      name: entry.name,
      enabled: !disabled.has(model.id),
      contextWindow: entry.contextWindow,
      maxOutputTokens: entry.maxOutputTokens,
      image: entry.input.includes('image'),
      tools: entry.tools === true,
      reasoning: entry.reasoning ?? [],
      creditMultiplier: entry.creditMultiplier ?? null,
      probe: record === undefined
        ? { state: 'none' }
        : { state: record.validation, efforts: record.efforts ?? [], at: record.at ?? 0 },
    }
  })
}

/** One detection request: a real streaming call carrying the effort under test. */
async function probeSend(credential, modelId, effort, signal) {
  const region = realmOf(credential)
  let userAgent
  try {
    userAgent = await upstream.chatUserAgent(region)
  } catch {
    userAgent = undefined
  }
  const payload = {
    model: modelId,
    stream: true,
    messages: [
      ...region === 'global' ? [{ role: 'system', content: 'You are a helpful assistant.' }] : [],
      { role: 'user', content: 'ping' },
    ],
    max_tokens: 1,
  }
  if (effort !== undefined) payload['reasoning_effort'] = effort
  let response
  try {
    response = await fetch(`${chatBase(region)}/v2/chat/completions`, {
      method: 'POST',
      headers: chatHeaders(credential, region, userAgent),
      body: JSON.stringify(payload),
      signal,
    })
  } catch (error) {
    return { status: 0, streamed: false, detail: `transport error: ${String(error)}` }
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    return { status: response.status, streamed: false, ...errorCodeOf(text) }
  }
  return { status: response.status, streamed: await readFirstEvent(response) }
}

/** Pull `extError.code` out of an upstream error body, if it is shaped that way. */
function errorCodeOf(text) {
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const extError = parsed['extError']
      if (typeof extError === 'object' && extError !== null && !Array.isArray(extError)) {
        const code = extError['code']
        if (typeof code === 'string') return { errorCode: code, detail: code }
      }
    }
  } catch {
    // Not JSON: a plain detail line.
  }
  return { detail: text.slice(0, 200) }
}

/** Consume just enough of a streaming response to know it really streams. */
async function readFirstEvent(response) {
  const body = response.body
  if (body === null) return false
  const reader = body.getReader()
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return false
      if (decoder.decode(value, { stream: true }).includes('data:')) return true
    }
  } catch {
    return false
  } finally {
    await reader.cancel().catch(() => {})
  }
}

/** Detect one model and store the observation. */
async function probeOne(providerId, modelId) {
  const credential = await credentialFor(providerId)
  if (credential === undefined) return { state: 'unavailable', reason: 'not signed in' }
  const models = await catalogFor(providerId, credential)
  const model = models.find(entry => entry.id === modelId)
  if (model === undefined) return { state: 'unavailable', reason: `unknown model: ${modelId}` }
  if (model.reasoning?.supports !== true) return { state: 'unavailable', reason: 'model does not reason' }
  if ((model.reasoning?.supportedEfforts?.length ?? 0) > 0) {
    return { state: 'unavailable', reason: 'model declares its levels' }
  }
  const outcome = await probeModel({
    send: (effort, signal) => probeSend(credential, modelId, effort, signal),
  })
  const record = {
    validation: outcome.validation,
    efforts: outcome.efforts ?? [],
    requests: outcome.requests,
    at: Date.now(),
  }
  await store.writeProbeRecord(modelId, record)
  if (outcome.validation === 'unknown') {
    return { state: 'unavailable', reason: outcome.reason ?? 'unknown' }
  }
  return { state: 'ok', validation: outcome.validation, efforts: record.efforts, requests: outcome.requests }
}

/** Run one check-in and record it. */
async function checkinNow(providerId) {
  const credential = await credentialFor(providerId)
  const result = await checkinService.checkIn(providerId, credential)
  const entry = {
    date: result.date,
    status: result.status,
    amount: result.amount ?? 0,
    message: result.message ?? '',
    at: result.timestamp,
  }
  await store.appendCheckinLog(providerId, entry)
  return entry
}

/** Whether one realm's check-in is due right now. */
async function checkinDue(providerId) {
  const settings = await store.readSettings()
  const log = await store.readCheckinLog(providerId)
  const today = getUtc8DateString()
  const lastDate = log.find(entry => entry.date === today)?.date
  return isDue({ schedule: settings.checkin, lastDate })
}

/** Run the check-in of every realm that is due. */
async function runDueCheckins() {
  for (const providerId of Object.keys(REGIONS)) {
    try {
      if (!(await store.readCredential(providerId))) continue
      if (!(await checkinDue(providerId))) continue
      await checkinNow(providerId)
    } catch {
      // A failed check-in is recorded by checkinNow itself; the timer keeps going.
    }
  }
}

/** The tools, as plain functions returning JSON-serialisable values. */
const handlers = {
  async status({ providerId }) {
    return await statusOf(providerId ?? 'workbuddy')
  },

  async models({ providerId }) {
    return { providerId: providerId ?? 'workbuddy', models: await modelsOf(providerId ?? 'workbuddy') }
  },

  async set_model_enabled({ providerId, modelId, enabled }) {
    const id = providerId ?? 'workbuddy'
    const settings = await store.readSettings()
    const disabled = new Set(settings.disabledModels[id] ?? [])
    if (enabled === true) disabled.delete(modelId)
    else disabled.add(modelId)
    await store.writeSettings({ disabledModels: { ...settings.disabledModels, [id]: [...disabled] } })
    return { providerId: id, modelId, enabled: enabled === true, disabled: [...disabled] }
  },

  async set_models_enabled({ providerId, enabled, modelIds }) {
    const id = providerId ?? 'workbuddy'
    const models = await modelsOf(id)
    const targets = Array.isArray(modelIds) && modelIds.length > 0 ? modelIds : models.map(model => model.id)
    const settings = await store.readSettings()
    const disabled = new Set(settings.disabledModels[id] ?? [])
    for (const modelId of targets) {
      if (enabled === true) disabled.delete(modelId)
      else disabled.add(modelId)
    }
    await store.writeSettings({ disabledModels: { ...settings.disabledModels, [id]: [...disabled] } })
    return { providerId: id, enabled: enabled === true, changed: targets.length, disabled: [...disabled] }
  },

  async probe_effort({ providerId, modelId }) {
    return await probeOne(providerId ?? 'workbuddy', modelId)
  },

  async probe_all({ providerId }) {
    const id = providerId ?? 'workbuddy'
    const credential = await credentialFor(id)
    if (credential === undefined) return { state: 'unavailable', reason: 'not signed in' }
    const models = await catalogFor(id, credential)
    const results = []
    for (const model of models) {
      if (model.reasoning?.supports !== true) continue
      if ((model.reasoning?.supportedEfforts?.length ?? 0) > 0) continue
      results.push({ modelId: model.id, ...(await probeOne(id, model.id)) })
    }
    return { providerId: id, results }
  },

  async checkin_now({ providerId }) {
    return await checkinNow(providerId ?? 'workbuddy')
  },

  async checkin_log({ providerId, limit }) {
    const id = providerId ?? 'workbuddy'
    const log = await store.readCheckinLog(id)
    return { providerId: id, entries: typeof limit === 'number' ? log.slice(0, limit) : log }
  },

  async checkin_settings(patch) {
    const settings = await store.readSettings()
    if (patch.enabled === undefined && patch.hour === undefined && patch.minute === undefined) {
      return settings.checkin
    }
    const next = await store.writeSettings({
      checkin: {
        ...settings.checkin,
        ...patch.enabled === undefined ? {} : { enabled: patch.enabled === true },
        ...patch.hour === undefined ? {} : { hour: Math.min(23, Math.max(0, Math.trunc(patch.hour))) },
        ...patch.minute === undefined ? {} : { minute: Math.min(59, Math.max(0, Math.trunc(patch.minute))) },
      },
    })
    return next.checkin
  },

  async signin_start({ providerId }) {
    const id = providerId ?? 'workbuddy'
    const attempt = await loginClient.begin(REGIONS[id])
    attempts.set(attempt.state, { attempt, providerId: id })
    return { providerId: id, state: attempt.state, authUrl: attempt.authUrl }
  },

  async signin_finish({ providerId, state }) {
    const pending = attempts.get(state)
    if (pending === undefined) return { state: 'unavailable', reason: 'unknown sign-in attempt' }
    const outcome = await loginClient.poll(pending.attempt)
    if (outcome.status !== 'complete') {
      return { state: 'pending', message: 'the browser half is not finished yet' }
    }
    const payload = payloadFromLogin(outcome.tokens, outcome.account, REGIONS[pending.providerId])
    await store.writeCredential(pending.providerId, payload)
    attempts.delete(state)
    return { state: 'ok', providerId: pending.providerId, nickname: payload.nickname ?? '', uid: payload.uid }
  },

  async signin_import({ providerId, document }) {
    const id = providerId ?? 'workbuddy'
    const payload = parseCredentialDocument(document)
    if (payload === undefined) throw new Error('that document carries no accessToken (expected a workbuddy.json)')
    const region = resolveRegion(payload.region, payload.domain)
    if (region !== REGIONS[id]) {
      throw new Error(`that document belongs to ${region === 'cn' ? 'WorkBuddy (国内版)' : 'WorkBuddy AI (国际版)'}, not this one`)
    }
    await store.writeCredential(id, payload)
    return { state: 'ok', providerId: id, nickname: payload.nickname ?? '', uid: payload.uid }
  },

  async logout({ providerId }) {
    const id = providerId ?? 'workbuddy'
    await store.clearCredential(id)
    await store.clearProbeRecords()
    return { state: 'ok', providerId: id }
  },

  async proxy_status() {
    const realms = []
    for (const realm of Object.keys(REGIONS)) {
      const proxy = proxies.get(realm)
      realms.push({
        realm,
        running: proxy?.server !== undefined,
        baseUrl: proxy?.server === undefined ? undefined : proxy.baseUrl(),
        signedIn: (await store.readCredential(realm)) !== undefined,
      })
    }
    return { realms, configPath: configPath() }
  },

  async sync_provider({ providerId }) {
    const id = providerId ?? 'workbuddy'
    const realm = id === 'workbuddy-ai' ? 'workbuddy-ai' : 'workbuddy'
    try {
      return await syncProviderFor(realm)
    } catch (error) {
      return { state: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
    }
  },
}



/** One JSON-RPC answer. */
export function answer(method, params) {
  if (method === 'initialize') {
    return {
      protocolVersion: params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'workbuddy', version: '0.1.0' },
    }
  }
  if (method === 'tools/list') return { tools: TOOLS }
  if (method === 'tools/call') {
    const tool = handlers[params?.name]
    if (tool === undefined) {
      return { content: [{ type: 'text', text: `Unknown tool ${params?.name}` }], isError: true }
    }
    // A tool that throws synchronously is as much a failure as one that
    // rejects: both have to answer with an error, never with silence.
    let running
    try {
      running = Promise.resolve(tool(params?.arguments ?? {}))
    } catch (error) {
      running = Promise.reject(error)
    }
    return running
      .then(value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] }))
      .catch(error => ({
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      }))
  }
  return undefined
}

/**
 * Start the local proxies and write the provider entries.
 *
 * Called when the server starts: the host reads `config.yaml` when it loads a
 * provider, so the entries have to be there before the user picks a model.
 */
export async function startProxies() {
  const started = []
  for (const realm of Object.keys(REGIONS)) {
    if ((await store.readCredential(realm)) === undefined) continue
    try {
      started.push(await syncProviderFor(realm))
    } catch {
      // A realm that is not signed in simply gets no provider entry.
    }
    ensureDaemon(realm)
  }
  return started
}

export { handlers, runDueCheckins, upstream, loginClient, checkinService, proxies }
