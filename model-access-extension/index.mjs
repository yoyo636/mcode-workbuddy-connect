/**
 * MiniMax Code model access extension: WorkBuddy models in MiniMax Code.
 *
 * The extension signs in to WorkBuddy (国内版 / 国际版) and serves its models
 * to the host over the OpenAI-compatible transport the host already speaks.
 *
 * Ported from masknull/dsh-workbuddy-connect (MIT) — the DeepSeek Harness
 * plugin that brought the same upstream into DSH. The upstream protocol is
 * unchanged; the host integration is new.
 */

import {
  REGION_CN,
  REGION_GLOBAL,
  classifyUpstreamError,
  realmOf,
} from './lib/protocol.mjs'
import { WorkBuddyUpstream } from './lib/upstream.mjs'
import { WorkBuddyLoginClient } from './lib/login.mjs'
import {
  CredentialCache,
  identityOf,
  needsRefresh,
  payloadAfterRefresh,
  payloadFromLogin,
  parseCredentialDocument,
  resolveRegion,
} from './lib/credential.mjs'
import {
  FALLBACK_WORKBUDDY_AI_MODELS,
  FALLBACK_WORKBUDDY_MODELS,
  rememberedModel,
  rememberCatalog,
  toModelEntry,
} from './lib/catalog.mjs'
import {
  readCredential,
  readDisabledModels,
  readProbeRecords,
  writeCredential,
} from './lib/store.mjs'

/** The two realms this extension serves. */
const REALMS = {
  workbuddy: { region: REGION_CN, plan: 'WorkBuddy' },
  'workbuddy-ai': { region: REGION_GLOBAL, plan: 'WorkBuddy AI' },
}

/** How often the browser login polls the upstream while the human signs in. */
const LOGIN_POLL_INTERVAL_MS = 3000

/** The upstream client every provider shares. */
const upstream = new WorkBuddyUpstream()

/** The login client every source shares. */
const loginClient = new WorkBuddyLoginClient()

/** In-flight refreshes, one per provider, so parallel requests share one. */
const refreshes = new Map()

/** The extension's own credential copies, one per provider. */
const caches = new Map()

/** The credential cache of one provider. */
function cacheOf(ctx, providerId) {
  const dataDir = ctx?.dataDir
  if (typeof dataDir !== 'string' || dataDir === '') return undefined
  let cache = caches.get(providerId)
  if (cache === undefined) {
    cache = new CredentialCache(dataDir)
    caches.set(providerId, cache)
  }
  return cache
}

/**
 * The credential payload of whatever the host handed over.
 *
 * The host passes the resolved credential (`{identity, payload}`); the login
 * handlers and the tests pass the payload itself. Both are accepted.
 */
function payloadOf(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'object' && value.payload !== undefined) return value.payload
  if (typeof value === 'object' && typeof value.accessToken === 'string') return value
  return undefined
}

/** The realm a payload belongs to. */
function regionOfPayload(payload, fallback) {
  if (payload?.region === REGION_GLOBAL) return REGION_GLOBAL
  if (payload?.domain) return realmOf({ domain: payload.domain })
  return fallback
}

/**
 * The freshest credential available for a provider.
 *
 * The host's copy is authoritative, but the extension keeps its own memory of
 * the newest token it has seen: the upstream rotates its refresh token, so a
 * renewal whose result the host did not persist would leave the next renewal
 * replaying a dead token.
 */
async function freshest(ctx, providerId, payload) {
  const cache = cacheOf(ctx, providerId)
  const cached = cache === undefined ? undefined : await cache.read(providerId)
  if (cached === undefined) return payload
  if (payload === undefined) return cached
  const cachedExpiry = typeof cached.expiresAt === 'number' ? cached.expiresAt : 0
  const payloadExpiry = typeof payload.expiresAt === 'number' ? payload.expiresAt : 0
  return cachedExpiry > payloadExpiry ? cached : payload
}

/**
 * The credential to work with: whatever the host handed over, else the
 * extension's own copy.
 *
 * A host that resolves the credential before every call always passes one;
 * the cache is the fallback for the paths that do not (a model list read
 * before the first sign-in, a transport bound after the host restarted).
 */
async function credentialFor(ctx, providerId, value) {
  const own = await freshest(ctx, providerId, payloadOf(value))
  const shared = await readCredential(providerId)
  if (own === undefined) return shared
  if (shared === undefined) return own
  const ownExpiry = typeof own.expiresAt === 'number' ? own.expiresAt : 0
  const sharedExpiry = typeof shared.expiresAt === 'number' ? shared.expiresAt : 0
  return sharedExpiry > ownExpiry ? shared : own
}

/** The credential to send when there is none: an anonymous one. */
const ANONYMOUS = Object.freeze({ accessToken: '', refreshToken: '', uid: '', domain: '' })

/**
 * Refresh one credential.
 *
 * A failed refresh still returns a not-yet-expired token, so an unreachable
 * refresh endpoint does not take down a working session.
 */
async function refresh(ctx, providerId, payload, { force = false } = {}) {
  const cache = cacheOf(ctx, providerId)
  const current = await freshest(ctx, providerId, payload)
  if (current === undefined) throw new Error(`workbuddy: no credential stored for ${providerId}`)
  if (!force && !needsRefresh(current)) return current
  if (current.refreshToken === '') {
    if (!force && current.expiresAt > Date.now() + 30_000) return current
    throw new Error('workbuddy: access token expired and no refresh token is stored; sign in again')
  }
  const pending = refreshes.get(providerId)
  if (pending !== undefined) return pending
  const work = (async () => {
    try {
      const outcome = await upstream.refreshToken(current)
      const refreshed = payloadAfterRefresh(current, outcome)
      if (cache !== undefined) await cache.write(providerId, refreshed)
      await writeCredential(providerId, refreshed)
      return refreshed
    } catch (error) {
      if (!force && current.expiresAt > Date.now() + 30_000) return current
      throw error
    } finally {
      refreshes.delete(providerId)
    }
  })()
  refreshes.set(providerId, work)
  return work
}

/**
 * The model entry list of a realm, from the upstream or from the fallback.
 *
 * Two things shape the list: the switches the plugin's pane wrote (a model
 * that is switched off disappears from the picker), and the effort detections
 * the plugin's detection runs produced (a verified set widens the thinking
 * levels of a model whose catalog declares none).
 */
async function modelsOf(ctx, providerId, payload) {
  const realm = REALMS[providerId]
  let models
  try {
    models = await upstream.fetchModels(payload, ctx?.signal)
  } catch {
    // The upstream is unreachable or the session died: the static roster still
    // names real model ids, so the provider stays usable while the user looks
    // at the sign-in state.
    models = realm.region === REGION_GLOBAL ? FALLBACK_WORKBUDDY_AI_MODELS : FALLBACK_WORKBUDDY_MODELS
  }
  rememberCatalog(realm.region, models)
  const disabled = new Set(await readDisabledModels(providerId))
  const records = await readProbeRecords()
  return models
    .filter(model => !disabled.has(model.id))
    .map(model => toModelEntry(model, records[model.id]))
}

/** The base URL the host's OpenAI-compatible client talks to. */
function baseUrlOf(region) {
  return region === REGION_GLOBAL ? 'https://www.workbuddy.ai/console' : 'https://copilot.tencent.com/v2'
}

/**
 * Classify one upstream failure for the host.
 *
 * `credential` failures are retryable: the host then renews the token and
 * replays the request, which is exactly what an expired access token needs.
 */
function classify(error) {
  const status = typeof error?.status === 'number' ? error.status : undefined
  const body = typeof error?.body === 'string'
    ? error.body
    : typeof error?.message === 'string'
      ? error.message
      : ''
  const kind = classifyUpstreamError(status ?? 0, body)
  if (kind === 'hard_credit') return { category: 'quota', code: 'insufficient_credit', retryable: false }
  if (kind === 'soft_rate') return { category: 'rate-limit', code: 'rate_limited', retryable: true }
  if (kind === 'session_dead') return { category: 'credential', code: 'session_expired', retryable: true }
  if (status === 401 || status === 403) return { category: 'credential', code: 'unauthorized', retryable: true }
  if (status === 404) return { category: 'model', code: 'not_found', retryable: false }
  if (status === 400) return { category: 'request', code: 'bad_request', retryable: false }
  if (status !== undefined && status >= 500) return { category: 'network', code: 'server_error', retryable: true }
  return { category: 'network', code: 'unknown', retryable: true }
}

/** The credit windows the host shows for an account. */
function usageWindows(credits) {
  const windows = []
  for (const account of credits.accounts ?? []) {
    const window = {
      name: account.packageName,
      unit: 'credits',
      ...account.unlimited === true
        ? {}
        : {
            ...account.size > 0 ? { amount: account.size, limit: account.size, used: Math.max(0, account.size - account.remain) } : {},
          },
    }
    const end = parsePackageEndTime(account.packageEndTime)
    windows.push({ ...window, ...end === undefined ? {} : { runsOutAt: end } })
  }
  if (credits.totalSize !== undefined && credits.totalSize > 0) {
    windows.push({
      name: 'total',
      unit: 'credits',
      amount: credits.totalSize,
      limit: credits.totalSize,
      used: Math.max(0, credits.totalSize - credits.total),
    })
  }
  return windows
}

/** The expiry of a package, as epoch milliseconds. */
function parsePackageEndTime(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Date.parse(`${value.trim().replace(' ', 'T')}+08:00`)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** The provider handlers of one realm. */
function createProvider(providerId) {
  const realm = REALMS[providerId]
  return {
    /** The models this account may use. */
    async models(ctx, _binding, credential) {
      const payload = await credentialFor(ctx, providerId, credential)
      if (payload === undefined) {
        // No credential yet: the static roster still names real model ids, so
        // the provider is visible before the sign-in instead of being empty.
        const realm = REALMS[providerId]
        const fallback = realm.region === REGION_GLOBAL ? FALLBACK_WORKBUDDY_AI_MODELS : FALLBACK_WORKBUDDY_MODELS
        rememberCatalog(realm.region, fallback)
        return fallback.map(toModelEntry)
      }
      return await modelsOf(ctx, providerId, payload)
    },

    /** The transport the host uses for one model. */
    async bindTransport(ctx, credential, model) {
      const payload = await credentialFor(ctx, providerId, credential) ?? ANONYMOUS
      const region = regionOfPayload(payload, realm.region)
      const known = rememberedModel(region, model?.id)
      return {
        api: 'openai-completions',
        modelId: model.id,
        baseUrl: baseUrlOf(region),
        fetch: (input, init) => upstream.chatRequest({
          credential: payload,
          region,
          model: known ?? { id: model.id },
          input,
          init,
        }),
      }
    },

    /** How the host should react to an upstream failure. */
    classifyError(error) {
      return classify(error)
    },

    /** The current credential, refreshed when it is about to expire. */
    async resolveOwned(ctx, binding, payload) {
      const current = await refresh(ctx, providerId, payloadOf(payload))
      return { identity: identityOf(providerId, current), payload: current }
    },

    /** A renewal the host asked for. */
    async renewOwned(ctx, binding, previous) {
      const current = await refresh(ctx, providerId, payloadOf(previous), { force: true })
      return { identity: identityOf(providerId, current), payload: current }
    },

    /** A renewal after the vendor rejected the token on a request. */
    async forceRenewOwned(ctx, binding, previous) {
      const current = await refresh(ctx, providerId, payloadOf(previous), { force: true })
      return { identity: identityOf(providerId, current), payload: current }
    },

    /** The remaining credit of this account. */
    async usage(ctx, _binding, credential) {
      const payload = await credentialFor(ctx, providerId, credential)
      if (payload === undefined) return { status: 'unknown', queriedAt: Date.now() }
      try {
        const credits = await upstream.fetchCredits(payload)
        const windows = usageWindows(credits)
        const known = windows.some(window => window.runsOutAt !== undefined)
        return {
          status: 'available',
          queriedAt: Date.now(),
          plan: realm.plan,
          windows,
          expiryStatus: credits.unlimited === true ? 'not_applicable' : known ? 'known' : 'unknown',
        }
      } catch {
        return { status: 'failed', queriedAt: Date.now() }
      }
    },

    /** The user removed the credential: drop the extension's own copy. */
    async forget(ctx) {
      const cache = cacheOf(ctx, providerId)
      if (cache !== undefined) await cache.remove(providerId)
    },
  }
}

/** The credential a pasted document or token pair yields. */
function payloadFromValues(values, region) {
  const document = typeof values?.document === 'string' ? values.document.trim() : ''
  if (document !== '') {
    const parsed = parseCredentialDocument(document)
    if (parsed === undefined) {
      throw new Error('that document carries no accessToken (expected a workbuddy.json)')
    }
    const documentRegion = resolveRegion(parsed.region, parsed.domain)
    if (documentRegion !== region) {
      throw new Error(`that document belongs to ${documentRegion === REGION_CN ? 'WorkBuddy (国内版)' : 'WorkBuddy AI (国际版)'}, not this one`)
    }
    return parsed
  }
  const accessToken = typeof values?.accessToken === 'string' ? values.accessToken.trim() : ''
  if (accessToken === '') {
    throw new Error('paste a workbuddy.json, or an accessToken')
  }
  const refreshToken = typeof values?.refreshToken === 'string' ? values.refreshToken.trim() : ''
  return {
    accessToken,
    refreshToken,
    expiresAt: 0,
    domain: '',
    region,
    uid: '',
  }
}

/** The login handlers of one realm. */
function createSource(providerId) {
  const realm = REALMS[providerId]
  return {
    login: {
      /** The browser sign-in: open the upstream URL, then poll for the token. */
      browser: {
        async begin(ctx) {
          const attempt = await loginClient.begin(realm.region)
          let settled = false
          let resolveLogin
          let fail
          const result = new Promise((resolve, reject) => {
            resolveLogin = resolve
            fail = reject
          })
          const cancel = () => {
            if (settled) return
            settled = true
            loginClient.forget(attempt.state)
            const error = new Error('workbuddy login cancelled')
            error['code'] = 'cancelled'
            fail(error)
          }
          ctx?.signal?.addEventListener('abort', cancel, { once: true })
          const poll = async () => {
            try {
              while (!settled) {
                if (ctx?.signal?.aborted) {
                  cancel()
                  return
                }
                const outcome = await loginClient.poll(attempt)
                if (outcome.status === 'complete') {
                  settled = true
                  loginClient.forget(attempt.state)
                  const payload = payloadFromLogin(outcome.tokens, outcome.account, realm.region)
                  const cache = cacheOf(ctx, providerId)
                  if (cache !== undefined) await cache.write(providerId, payload)
                  await writeCredential(providerId, payload)
                  resolveLogin({
                    kind: 'direct-owned',
                    providerId,
                    credentialSchema: 1,
                    identity: identityOf(providerId, payload),
                    payload,
                  })
                  return
                }
                await delay(LOGIN_POLL_INTERVAL_MS, ctx?.signal)
              }
            } catch (error) {
              if (settled) return
              settled = true
              loginClient.forget(attempt.state)
              fail(error)
            }
          }
          void poll()
          return { view: { kind: 'browser', url: attempt.authUrl }, result, cancel }
        },
      },

      /** The sign-in without a browser: paste an existing credential. */
      import: {
        async begin(ctx) {
          let resolveLogin
          let fail
          const result = new Promise((resolve, reject) => {
            resolveLogin = resolve
            fail = reject
          })
          const view = {
            kind: 'secret-form',
            fields: [
              { id: 'document', label: 'workbuddy.json 内容（可选）' },
              { id: 'accessToken', label: 'accessToken（可选）' },
              { id: 'refreshToken', label: 'refreshToken（可选）' },
            ],
          }
          const submit = async (values) => {
            try {
              const payload = payloadFromValues(values, realm.region)
              const cache = cacheOf(ctx, providerId)
              if (cache !== undefined) await cache.write(providerId, payload)
              await writeCredential(providerId, payload)
              resolveLogin({
                kind: 'direct-owned',
                providerId,
                credentialSchema: 1,
                identity: identityOf(providerId, payload),
                payload,
              })
            } catch (error) {
              fail(error)
            }
          }
          return { view, submit, result, cancel: () => fail(new Error('workbuddy login cancelled')) }
        },
      },
    },
  }
}

/** A cancellable delay. */
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export default {
  providers: {
    workbuddy: createProvider('workbuddy'),
    'workbuddy-ai': createProvider('workbuddy-ai'),
  },
  sources: {
    workbuddy: createSource('workbuddy'),
    'workbuddy-ai': createSource('workbuddy-ai'),
  },
}
