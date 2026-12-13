/**
 * WorkBuddy credential handling.
 *
 * The host keeps the credential (macOS Keychain) and hands it back to every
 * handler as an opaque `payload`; this module defines what that payload holds
 * and how it is refreshed. A copy is also kept in the extension's data
 * directory, because the upstream rotates its refresh token: a renewal whose
 * result the host did not persist would leave the next renewal replaying a
 * dead token.
 *
 * Ported from masknull/dsh-workbuddy-connect (MIT).
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { REGION_GLOBAL, isObject, realmOf } from './protocol.mjs'

/** Refresh this long before actual expiry. */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000

/** Basename of the local credential copy inside the extension's data directory. */
export const CREDENTIAL_FILE_NAME = 'workbuddy-credentials.json'

/** Normalize an expiry that may arrive in seconds or milliseconds. */
function expiryToMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return value > 1e12 ? value : value * 1000
}

function optionalString(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Parse a WorkBuddy credential document in either on-disk layout: the nested
 * form `{"auth":{…},"account":{…}}` and the flat form hand-written files use.
 *
 * Tolerance is deliberate: this is a published cross-tool format, and a file
 * written by a sibling tool must keep loading rather than silently signing the
 * user out. Two spellings of "which realm" are accepted — a top-level `region`
 * and a nested `auth.realm` — because both are in use.
 */
export function parseCredentialDocument(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isObject(parsed)) return undefined
  let auth
  let identity
  if (isObject(parsed['auth'])) {
    auth = parsed['auth']
    identity = isObject(parsed['account']) ? parsed['account'] : {}
  } else {
    auth = parsed
    identity = parsed
  }
  const accessToken = typeof auth['accessToken'] === 'string' ? auth['accessToken'] : ''
  if (accessToken === '') return undefined
  const realm = optionalString(parsed['region']) ?? optionalString(auth['realm'])
  const refreshExpiresAt = typeof auth['refreshExpiresAt'] === 'number' ? expiryToMs(auth['refreshExpiresAt']) : undefined
  const enterpriseId = optionalString(identity['enterpriseId'])
  const nickname = optionalString(identity['nickname'])
  return {
    accessToken,
    refreshToken: typeof auth['refreshToken'] === 'string' ? auth['refreshToken'] : '',
    expiresAt: typeof auth['expiresAt'] === 'number' ? expiryToMs(auth['expiresAt']) : 0,
    ...refreshExpiresAt === undefined ? {} : { refreshExpiresAt },
    domain: optionalString(auth['domain']) ?? '',
    ...realm === undefined ? {} : { region: realm.trim().toLowerCase() === 'global' ? REGION_GLOBAL : 'cn' },
    uid: optionalString(identity['uid']) ?? '',
    ...enterpriseId === undefined ? {} : { enterpriseId },
    ...nickname === undefined ? {} : { nickname },
  }
}

/**
 * Build the payload of a finished login.
 *
 * `expiresInSec` of 0 means the upstream did not say; the payload then carries
 * no expiry, which reads as "must refresh before use" rather than as a wrong
 * date.
 */
export function payloadFromLogin(tokens, account, region) {
  const domain = tokens.domain ?? ''
  return {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken ?? '',
    ...tokens.expiresInSec > 0 ? { expiresAt: Date.now() + tokens.expiresInSec * 1000 } : {},
    domain,
    region: resolveRegion(region, domain),
    uid: account?.uid ?? '',
    ...account?.enterpriseId ? { enterpriseId: account.enterpriseId } : {},
    ...account?.nickname ? { nickname: account.nickname } : {},
  }
}

/** The realm a payload belongs to: an explicit region wins over the domain. */
export function resolveRegion(region, domain) {
  if (region === REGION_GLOBAL) return REGION_GLOBAL
  if (typeof domain === 'string' && domain.trim() !== '') return realmOf({ domain })
  return 'cn'
}

/** Whether a payload's access token is inside the refresh margin. */
export function needsRefresh(payload, marginMs = REFRESH_MARGIN_MS) {
  const expiresAt = payload?.expiresAt
  if (typeof expiresAt !== 'number' || expiresAt <= 0) return true
  return Date.now() + marginMs >= expiresAt
}

/** Apply a refresh outcome to a payload. */
export function payloadAfterRefresh(payload, outcome) {
  return {
    ...payload,
    accessToken: outcome.accessToken,
    ...outcome.refreshToken === undefined ? {} : { refreshToken: outcome.refreshToken },
    ...outcome.expiresInSec === undefined
      ? {}
      : { expiresAt: Date.now() + outcome.expiresInSec * 1000 },
    ...outcome.domain === undefined || outcome.domain === '' ? {} : { domain: outcome.domain },
  }
}

/**
 * The identity the host shows for this credential.
 *
 * `subject` identifies the account without carrying anything secret: the uid
 * when the upstream reported one, the nickname otherwise, and the realm's name
 * as the last resort. `accountMasked` is what the UI shows.
 */
export function identityOf(providerId, payload) {
  const subject = payload?.uid || payload?.nickname || providerId
  const masked = payload?.nickname
    ? `${payload.nickname.slice(0, 1)}***${payload.nickname.slice(-1)}`
    : payload?.uid
      ? `***${payload.uid.slice(-4)}`
      : undefined
  return {
    providerId,
    region: resolveRegion(payload?.region, payload?.domain ?? ''),
    tenant: 'personal',
    subject,
    ...masked === undefined ? {} : { accountMasked: masked },
  }
}

/**
 * The extension's own copy of the credential.
 *
 * The host owns the authoritative copy; this file is the extension's memory of
 * the freshest token it has seen, so a renewal is never lost when the host
 * does not persist the result of a proactive refresh.
 */
export class CredentialCache {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.file = join(dataDir, CREDENTIAL_FILE_NAME)
    this.state = undefined
  }

  /** Read the cached payload for a provider, or undefined. */
  async read(providerId) {
    if (this.state === undefined) {
      try {
        const parsed = JSON.parse(await readFile(this.file, 'utf8'))
        this.state = isObject(parsed) ? parsed : {}
      } catch {
        this.state = {}
      }
    }
    const entry = this.state[providerId]
    return isObject(entry) ? entry : undefined
  }

  /** Persist a payload for a provider. */
  async write(providerId, payload) {
    const state = { ...(this.state ?? {}) }
    state[providerId] = payload
    this.state = state
    try {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
      await writeFile(this.file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    } catch {
      // The cache is a convenience; the host's copy is authoritative.
    }
  }

  /** Forget a provider's copy. */
  async remove(providerId) {
    const state = { ...(this.state ?? {}) }
    delete state[providerId]
    this.state = state
    try {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
      await writeFile(this.file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    } catch {
      // Nothing to clean up if the file cannot be written.
    }
  }
}
