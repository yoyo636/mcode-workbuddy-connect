import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WorkBuddyCheckInService, getUtc8DateString, isDue } from '../plugin/lib/checkin.mjs'
import { probeModel } from '../plugin/lib/probe.mjs'

const credential = {
  accessToken: 'token-123',
  refreshToken: 'refresh-123',
  uid: 'uid-42',
  domain: 'copilot.tencent.com',
  region: 'cn',
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('check-in', () => {
  it('reads a successful claim', async () => {
    const calls = []
    const service = new WorkBuddyCheckInService({
      fetch: async (url, init) => {
        calls.push({ url, init })
        return json({ code: 0, msg: 'OK', data: { credit: 12 } })
      },
    })
    const result = await service.checkIn('workbuddy', credential)
    assert.equal(result.status, 'claimed')
    assert.equal(result.amount, 12)
    assert.equal(calls[0].url, 'https://www.workbuddy.cn/v2/billing/meter/daily-checkin')
    assert.equal(calls[0].init.headers['Authorization'], 'Bearer token-123')
    assert.equal(calls[0].init.headers['X-User-Id'], 'uid-42')
    assert.equal(calls[0].init.headers['X-No-Enterprise-Id'], '1')
  })

  it('reads an already claimed day', async () => {
    const service = new WorkBuddyCheckInService({
      fetch: async () => json({ code: 10001, msg: '今天已签到' }, 400),
    })
    const result = await service.checkIn('workbuddy', credential)
    assert.equal(result.status, 'already-claimed')
  })

  it('reads a campaign that is not running', async () => {
    const service = new WorkBuddyCheckInService({
      fetch: async () => json({ code: 0, msg: '活动未开启', data: { active: false } }),
    })
    const result = await service.checkIn('workbuddy', credential)
    assert.equal(result.status, 'no-campaign')
  })

  it('reads a failure', async () => {
    const service = new WorkBuddyCheckInService({
      fetch: async () => json({ code: 500, msg: 'boom' }, 500),
    })
    const result = await service.checkIn('workbuddy', credential)
    assert.equal(result.status, 'error')
  })

  it('asks the international endpoint for the international realm', async () => {
    const calls = []
    const service = new WorkBuddyCheckInService({
      fetch: async (url) => {
        calls.push(url)
        return json({ code: 0, msg: 'OK', data: { credit: 3 } })
      },
    })
    await service.checkIn('workbuddy-ai', { ...credential, region: 'global', domain: 'workbuddy.ai' })
    assert.equal(calls[0], 'https://www.workbuddy.ai/v2/billing/meter/daily-checkin')
  })

  it('fails without a token', async () => {
    const service = new WorkBuddyCheckInService({ fetch: async () => json({ code: 0 }) })
    const result = await service.checkIn('workbuddy', undefined)
    assert.equal(result.status, 'error')
  })
})

describe('the daily schedule', () => {
  const at = (hour, minute) => {
    // A moment whose UTC+8 clock reads the given time.
    const now = new Date()
    const utc8 = new Date(now.getTime() + (now.getTimezoneOffset() + 480) * 60_000)
    utc8.setHours(hour, minute, 0, 0)
    return utc8.getTime() - (now.getTimezoneOffset() + 480) * 60_000
  }

  it('is due once the scheduled moment has passed', () => {
    assert.equal(isDue({ now: at(10, 5), schedule: { enabled: true, hour: 10, minute: 0 }, lastDate: undefined }), true)
  })

  it('is not due before the scheduled moment', () => {
    assert.equal(isDue({ now: at(9, 30), schedule: { enabled: true, hour: 10, minute: 0 }, lastDate: undefined }), false)
  })

  it('is not due again on the same day', () => {
    const today = getUtc8DateString(at(10, 5))
    assert.equal(isDue({ now: at(11, 0), schedule: { enabled: true, hour: 10, minute: 0 }, lastDate: today }), false)
  })

  it('is not due when it is switched off', () => {
    assert.equal(isDue({ now: at(23, 0), schedule: { enabled: false, hour: 10, minute: 0 }, lastDate: undefined }), false)
  })

  it('catches up after a machine that was asleep', () => {
    assert.equal(isDue({ now: at(23, 0), schedule: { enabled: true, hour: 10, minute: 0 }, lastDate: undefined }), true)
  })
})

describe('the effort detection', () => {
  const accepting = (efforts) => async (effort) => {
    if (effort === undefined) return { status: 200, streamed: true }
    if (efforts.includes(effort)) return { status: 200, streamed: true }
    return { status: 400, streamed: false, errorCode: 'invalid_reasoning_effort' }
  }

  it('finds the accepted levels when the upstream validates the field', async () => {
    const outcome = await probeModel({
      send: accepting(['low', 'high']),
      candidates: ['low', 'medium', 'high'],
      sentinel: () => 'probe_sentinel_fixed',
    })
    assert.equal(outcome.validation, 'validating')
    assert.deepEqual(outcome.efforts, ['low', 'high'])
  })

  it('reports a non-validating upstream when the sentinel is accepted', async () => {
    const outcome = await probeModel({
      send: async () => ({ status: 200, streamed: true }),
      sentinel: () => 'probe_sentinel_fixed',
    })
    assert.equal(outcome.validation, 'non-validating')
    assert.deepEqual(outcome.efforts, [])
  })

  it('reports unknown when the baseline fails', async () => {
    const outcome = await probeModel({
      send: async () => ({ status: 401, streamed: false }),
      sentinel: () => 'probe_sentinel_fixed',
    })
    assert.equal(outcome.validation, 'unknown')
    assert.match(outcome.reason, /baseline/)
  })

  it('reports unknown when the sentinel fails for another reason', async () => {
    const outcome = await probeModel({
      send: async (effort) => (effort === undefined
        ? { status: 200, streamed: true }
        : { status: 500, streamed: false }),
      sentinel: () => 'probe_sentinel_fixed',
    })
    assert.equal(outcome.validation, 'unknown')
    assert.match(outcome.reason, /sentinel/)
  })

  it('spends one request per step', async () => {
    const outcome = await probeModel({
      send: accepting(['low', 'medium', 'high']),
      candidates: ['low', 'medium', 'high'],
      sentinel: () => 'probe_sentinel_fixed',
    })
    assert.equal(outcome.requests, 5)
  })
})
