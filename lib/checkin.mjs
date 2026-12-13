/**
 * WorkBuddy daily check-in.
 *
 * Ported from masknull/dsh-workbuddy-connect (MIT).
 *
 * - CN: https://www.workbuddy.cn/v2/billing/meter/daily-checkin
 * - International: https://www.workbuddy.ai/v2/billing/meter/daily-checkin
 *
 * The answer is classified into four states — claimed, already claimed, no
 * campaign, error — because they mean different things to the user: the first
 * two are a success, the third says the campaign is not running, and the last
 * says the call itself failed.
 */

import { createHash } from 'node:crypto'
import { REGION_GLOBAL, realmOf } from './protocol.mjs'

const DEFAULT_TIMEOUT_MS = 15_000
const CN_CHECKIN_URL = 'https://www.workbuddy.cn/v2/billing/meter/daily-checkin'
const GLOBAL_CHECKIN_URL = 'https://www.workbuddy.ai/v2/billing/meter/daily-checkin'
const GLOBAL_DOMAIN = 'www.workbuddy.ai'
const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'

/** One stable 36-hex identifier for an account and purpose. */
function deriveAccountStableId(uid, purpose) {
  return createHash('sha256').update(`wb2a:${purpose}:${uid}`).digest('hex').slice(0, 36)
}

/** The device headers an account's requests carry. */
function accountDeviceHeaders(uid) {
  if (!uid || uid.trim() === '') return {}
  return {
    'X-Machine-ID': deriveAccountStableId(uid, 'machine'),
    'X-Session-ID': deriveAccountStableId(uid, 'session'),
  }
}

/** The current date in `YYYY-MM-DD`, standardized on UTC+8 (Beijing time). */
export function getUtc8DateString(nowMs = Date.now()) {
  const d = new Date(nowMs)
  const utc8 = new Date(d.getTime() + (d.getTimezoneOffset() + 480) * 60_000)
  const y = utc8.getFullYear()
  const m = String(utc8.getMonth() + 1).padStart(2, '0')
  const day = String(utc8.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** The UTC+8 clock of a moment, as `HH:MM`. */
export function getUtc8Clock(nowMs = Date.now()) {
  const d = new Date(nowMs)
  const utc8 = new Date(d.getTime() + (d.getTimezoneOffset() + 480) * 60_000)
  return {
    hour: utc8.getHours(),
    minute: utc8.getMinutes(),
  }
}

/** The check-in service. */
export class WorkBuddyCheckInService {
  constructor(options = {}) {
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  /**
   * Run one check-in.
   *
   * The check-in spends nothing of the account's credit, which is why it may
   * run on a schedule; the detection sweep may not, and asks first.
   */
  async checkIn(providerId, credential, signal) {
    const nowMs = Date.now()
    const today = getUtc8DateString(nowMs)
    if (!credential || !credential.accessToken || credential.accessToken.trim() === '') {
      return { providerId, date: today, timestamp: nowMs, status: 'error', message: 'No access token available' }
    }

    const isGlobal = realmOf(credential) === REGION_GLOBAL || providerId.includes('ai')
    const checkInUrl = isGlobal ? GLOBAL_CHECKIN_URL : CN_CHECKIN_URL
    const origin = isGlobal ? 'https://www.workbuddy.ai' : 'https://www.workbuddy.cn'

    const headers = {
      'Authorization': `Bearer ${credential.accessToken}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/plain, */*',
      'Origin': origin,
      'Referer': `${origin}/profile/growth-center`,
      'User-Agent': CLIENT_UA,
      'X-CodeBuddy-Request': '1',
      'Accept-Language': isGlobal ? 'en-US' : 'zh-CN',
      ...accountDeviceHeaders(credential.uid),
    }
    if (credential.uid && credential.uid.trim() !== '') headers['X-User-Id'] = credential.uid
    if (isGlobal) {
      headers['X-Domain'] = GLOBAL_DOMAIN
      headers['X-No-Enterprise-Id'] = '1'
    } else {
      if (credential.enterpriseId && credential.enterpriseId.trim() !== '') {
        headers['X-Enterprise-Id'] = credential.enterpriseId
        headers['X-Tenant-Id'] = credential.enterpriseId
      } else {
        headers['X-No-Enterprise-Id'] = '1'
      }
      if (credential.domain && credential.domain.trim() !== '') headers['X-Domain'] = credential.domain
    }

    const combinedSignal = signal ?? AbortSignal.timeout(this.timeoutMs)
    try {
      const response = await this.fetchImpl(checkInUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
        signal: combinedSignal,
      })
      let bodyText = ''
      try {
        bodyText = await response.text()
      } catch {
        // Fall through to the parse failure.
      }
      let data
      try {
        data = JSON.parse(bodyText)
      } catch {
        data = undefined
      }
      const code = typeof data?.code === 'number' ? data.code : undefined
      const msg = typeof data?.msg === 'string'
        ? data.msg
        : typeof data?.message === 'string'
          ? data.message
          : ''

      // Already claimed: HTTP 400 with code 10001, or a message that says so.
      const isAlreadyClaimed =
        code === 10001 ||
        msg.includes('今天已签到') ||
        msg.includes('已签到') ||
        msg.toLowerCase().includes('already')
      if (isAlreadyClaimed) {
        return { providerId, date: today, timestamp: nowMs, status: 'already-claimed', message: msg || 'Already checked in today' }
      }

      // No campaign running.
      const isNoCampaign =
        data?.data?.active === false ||
        msg.includes('活动未开启') ||
        msg.includes('已过期') ||
        msg.toLowerCase().includes('not active')
      if (isNoCampaign) {
        return { providerId, date: today, timestamp: nowMs, status: 'no-campaign', message: msg || 'Check-in campaign not active' }
      }

      // Claimed.
      const isClaimedSuccess = response.ok && (code === 0 || code === 200 || code === undefined)
      if (isClaimedSuccess) {
        const amountCandidate =
          data?.data?.credit ??
          data?.data?.amount ??
          data?.data?.points ??
          data?.credit ??
          data?.amount ??
          data?.points
        const amount = typeof amountCandidate === 'number' && Number.isFinite(amountCandidate) ? amountCandidate : undefined
        return {
          providerId,
          date: today,
          timestamp: nowMs,
          status: 'claimed',
          ...amount === undefined ? {} : { amount },
          message: msg || (amount ? `Claimed ${amount} credits` : 'Check-in successful'),
        }
      }

      return {
        providerId,
        date: today,
        timestamp: nowMs,
        status: 'error',
        message: msg || `HTTP ${response.status}: ${bodyText.slice(0, 100)}`,
      }
    } catch (error) {
      return {
        providerId,
        date: today,
        timestamp: nowMs,
        status: 'error',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }
}

/**
 * Whether today's check-in still has to happen.
 *
 * The catch-up rule: a machine that was asleep at the scheduled moment still
 * checks in once it is back, as long as today has no record yet.
 */
export function isDue({ now = Date.now(), schedule, lastDate }) {
  if (schedule === undefined || schedule.enabled === false) return false
  if (lastDate === getUtc8DateString(now)) return false
  const clock = getUtc8Clock(now)
  const minutesNow = clock.hour * 60 + clock.minute
  const minutesAt = schedule.hour * 60 + schedule.minute
  return minutesNow >= minutesAt
}
