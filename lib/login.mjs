/**
 * WorkBuddy login, for both realms.
 *
 * The desktop apps and the official CLI both sign in through a two-step
 * endpoint pair on the same host that serves chat: `auth/state` issues a
 * pending `state` plus the browser URL the human must open, and `auth/token`
 * reports the outcome of that browser visit. Nothing here reads a file the
 * desktop app wrote — the extension obtains its own credential.
 *
 * Ported from masknull/dsh-workbuddy-connect (MIT).
 *
 * Two details are load-bearing:
 *
 * - **One cookie jar per attempt.** The CN gateway tags the `auth/state`
 *   response with a routing cookie and correlates the browser's completion
 *   with the state it issued, so the state request and every later poll must
 *   present the same jar.
 * - **A pending login is not an error.** `auth/token` answers HTTP 200 with
 *   business code 11217 while the human has not finished.
 */

import { REGION_CN, REGION_GLOBAL, isObject, regionOf } from './protocol.mjs'

/** Upstream host per realm; both serve the identical plugin login paths. */
const LOGIN_BASE = {
  [REGION_CN]: 'https://copilot.tencent.com',
  [REGION_GLOBAL]: 'https://www.workbuddy.ai',
}

/**
 * Origin and Referer per realm. They are not the same host as the API: the CN
 * deployment serves `copilot.tencent.com` for the `codebuddy.cn` site, and the
 * gateway rejects a request whose Origin does not match the realm it targets.
 */
const LOGIN_ORIGIN = {
  [REGION_CN]: 'https://www.codebuddy.cn',
  [REGION_GLOBAL]: 'https://www.workbuddy.ai',
}

/** CLI identity the login endpoints expect; unrelated to the chat User-Agent. */
const LOGIN_USER_AGENT = 'CLI/2.63.2 CodeBuddy/2.63.2'

/** Login round trips are interactive; a slow one is dead, not merely slow. */
const LOGIN_TIMEOUT_MS = 30_000

/** Business code `auth/token` returns while the browser half is unfinished. */
export const LOGIN_PENDING_CODE = 11217

/** Path of the state issuer, relative to the realm's base URL. */
const AUTH_STATE_PATH = '/v2/plugin/auth/state?platform=CLI'

/** Poll and account paths; both take the state as a query parameter. */
function authTokenPath(state) {
  return `/v2/plugin/auth/token?state=${encodeURIComponent(state)}`
}

function loginAccountPath(state) {
  return `/v2/plugin/login/account?state=${encodeURIComponent(state)}`
}

/** A minimal cookie jar, scoped to one login attempt. */
class LoginCookieJar {
  constructor() {
    this.cookies = new Map()
  }

  /** Record every cookie the response set, last write winning per name. */
  absorb(response) {
    for (const raw of response.headers.getSetCookie?.() ?? []) {
      const pair = raw.split(';', 1)[0] ?? ''
      const separator = pair.indexOf('=')
      if (separator <= 0) continue
      const name = pair.slice(0, separator).trim()
      const value = pair.slice(separator + 1).trim()
      if (name !== '') this.cookies.set(name, value)
    }
  }

  /** The Cookie header for this attempt, or undefined when it holds nothing. */
  header() {
    if (this.cookies.size === 0) return undefined
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
  }
}

/** One upstream `{code,msg,data}` reply, decoded tolerantly. */
async function readEnvelope(response) {
  const text = await response.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`workbuddy login: upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`)
  }
  if (!isObject(parsed)) {
    throw new Error(`workbuddy login: upstream returned an unexpected document (http ${response.status})`)
  }
  return {
    code: typeof parsed['code'] === 'number' ? parsed['code'] : 0,
    msg: typeof parsed['msg'] === 'string' ? parsed['msg'] : '',
    data: 'data' in parsed ? parsed['data'] : undefined,
  }
}

function optionalString(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Normalize a realm spelling, folding anything unrecognised onto CN so a
 * missing or mistyped value behaves like the deployment the extension ships for.
 */
export function normalizeLoginRegion(region) {
  return String(region ?? '').trim().toLowerCase() === 'global' ? REGION_GLOBAL : REGION_CN
}

/**
 * The realm a finished login belongs to: the realm the attempt was started
 * against, falling back to what the returned domain says when the attempt
 * carried none.
 */
export function resolveLoginRegion(region, domain) {
  if (String(domain ?? '').trim() === '') return region
  return regionOf(domain)
}

/**
 * The login client. One instance serves both realms; each attempt owns its
 * own cookie jar, keyed by the state it issued.
 */
export class WorkBuddyLoginClient {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.jars = new Map()
  }

  /** Request headers for one realm, carrying the attempt's cookies when it has any. */
  headers(region, jar) {
    const origin = LOGIN_ORIGIN[region]
    const cookie = jar?.header()
    return {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest',
      'Origin': origin,
      'Referer': `${origin}/`,
      'User-Agent': LOGIN_USER_AGENT,
      ...cookie === undefined ? {} : { Cookie: cookie },
    }
  }

  /**
   * Issue one attempt: obtain the state and the URL the human must open.
   *
   * The response's cookies are retained under the returned state, because the
   * poll that finishes this attempt has to present them.
   */
  async begin(region) {
    const jar = new LoginCookieJar()
    const response = await this.fetchImpl(`${LOGIN_BASE[region]}${AUTH_STATE_PATH}`, {
      method: 'POST',
      headers: this.headers(region),
      body: '{}',
      signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
    })
    jar.absorb(response)
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) {
      throw new Error(`workbuddy login: auth state failed (http ${response.status}, code ${envelope.code}): ${envelope.msg.slice(0, 160)}`)
    }
    const data = isObject(envelope.data) ? envelope.data : {}
    const state = optionalString(data['state'])
    const authUrl = optionalString(data['authUrl'])
    if (state === undefined || authUrl === undefined) {
      throw new Error('workbuddy login: auth state reply carried no state or authUrl')
    }
    this.jars.set(state, jar)
    return { state, authUrl, region }
  }

  /** Drop a finished or abandoned attempt's jar. */
  forget(state) {
    this.jars.delete(state)
  }

  /**
   * Poll one attempt once. The caller drives the cadence.
   *
   * `pending` covers both "the human has not finished" (business code 11217)
   * and "the gateway refused this poll yet" (a 4xx while the browser half is
   * still open). A transport failure, or a 5xx, is a real error and is thrown.
   */
  async poll(attempt) {
    const jar = this.jars.get(attempt.state)
    const response = await this.fetchImpl(`${LOGIN_BASE[attempt.region]}${authTokenPath(attempt.state)}`, {
      method: 'GET',
      headers: this.headers(attempt.region, jar),
      signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
    })
    jar?.absorb(response)
    if (response.status >= 500) {
      throw new Error(`workbuddy login: token endpoint failed (http ${response.status})`)
    }
    if (response.status >= 400) return { status: 'pending' }
    const envelope = await readEnvelope(response)
    if (envelope.code === LOGIN_PENDING_CODE) return { status: 'pending' }
    if (envelope.code !== 0) return { status: 'pending' }
    const data = isObject(envelope.data) ? envelope.data : {}
    const accessToken = optionalString(data['accessToken'])
    if (accessToken === undefined) return { status: 'pending' }
    const tokens = {
      accessToken,
      refreshToken: optionalString(data['refreshToken']) ?? '',
      expiresInSec: typeof data['expiresIn'] === 'number' && data['expiresIn'] > 0 ? data['expiresIn'] : 0,
      domain: optionalString(data['domain']) ?? '',
    }
    return { status: 'complete', tokens, account: await this.fetchAccount(attempt, tokens.accessToken, jar) }
  }

  /**
   * Read the account identity for a finished attempt.
   *
   * Best effort by design: the token bundle is what makes the credential
   * usable, and the identity only improves the display name and the
   * `X-User-Id` header. A failure here must not discard a working login.
   */
  async fetchAccount(attempt, accessToken, jar) {
    try {
      const response = await this.fetchImpl(`${LOGIN_BASE[attempt.region]}${loginAccountPath(attempt.state)}`, {
        method: 'GET',
        headers: { ...this.headers(attempt.region, jar), Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
      })
      jar?.absorb(response)
      if (!response.ok) return { uid: '' }
      const envelope = await readEnvelope(response)
      const data = isObject(envelope.data) ? envelope.data : {}
      const enterpriseId = optionalString(data['enterpriseId'])
      const nickname = optionalString(data['nickname'])
      return {
        uid: optionalString(data['uid']) ?? '',
        ...enterpriseId === undefined ? {} : { enterpriseId },
        ...nickname === undefined ? {} : { nickname },
      }
    } catch {
      return { uid: '' }
    }
  }
}
