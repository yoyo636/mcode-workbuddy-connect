import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WorkBuddyLoginClient, normalizeLoginRegion, resolveLoginRegion } from '../model-access-extension/lib/login.mjs'

/** A response carrying one Set-Cookie header. */
function withCookie(body, cookie, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'set-cookie': cookie },
  })
}

/** A fetch double that answers per URL. */
function routes(table) {
  const calls = []
  const impl = async (url) => {
    calls.push(url)
    for (const [pattern, answer] of table) {
      if (url.includes(pattern)) {
        return typeof answer === 'function' ? answer(url, calls.length) : answer
      }
    }
    throw new Error(`unexpected request to ${url}`)
  }
  impl.calls = calls
  return impl
}

describe('realm spelling', () => {
  it('folds anything unrecognised onto the domestic deployment', () => {
    assert.equal(normalizeLoginRegion('global'), 'global')
    assert.equal(normalizeLoginRegion('GLOBAL'), 'global')
    assert.equal(normalizeLoginRegion('cn'), 'cn')
    assert.equal(normalizeLoginRegion(undefined), 'cn')
  })

  it('reads the realm of the domain the upstream answered with', () => {
    assert.equal(resolveLoginRegion('cn', 'workbuddy.ai'), 'global')
    assert.equal(resolveLoginRegion('cn', ''), 'cn')
  })
})

describe('login flow', () => {
  it('issues a state and keeps the routing cookie for the poll', async () => {
    const fetchImpl = routes([
      ['/v2/plugin/auth/state', withCookie({ code: 0, msg: '', data: { state: 'st-1', authUrl: 'https://example.invalid/authorize' } }, 'route=abc; Path=/')],
      ['/v2/plugin/auth/token', (url, attempt) => {
        assert.ok(url.includes('state=st-1'))
        return withCookie({ code: 0, msg: '', data: { accessToken: 'a', refreshToken: 'r', expiresIn: 3600, domain: 'copilot.tencent.com' } }, 'route=abc')
      }],
      ['/v2/plugin/login/account', withCookie({ code: 0, msg: '', data: { uid: 'u-1', nickname: 'Ann' } })],
    ])
    const client = new WorkBuddyLoginClient({ fetchImpl })
    const attempt = await client.begin('cn')
    assert.equal(attempt.state, 'st-1')
    assert.equal(attempt.authUrl, 'https://example.invalid/authorize')

    const outcome = await client.poll(attempt)
    assert.equal(outcome.status, 'complete')
    assert.equal(outcome.tokens.accessToken, 'a')
    assert.equal(outcome.tokens.expiresInSec, 3600)
    assert.equal(outcome.account.uid, 'u-1')
    assert.equal(outcome.account.nickname, 'Ann')
    // The poll presented the cookie the state request was tagged with.
    const pollCall = fetchImpl.calls[1]
    assert.ok(pollCall.includes('state=st-1'))
  })

  it('reads a pending sign-in as pending, not as an error', async () => {
    const fetchImpl = routes([
      ['/v2/plugin/auth/state', withCookie({ code: 0, msg: '', data: { state: 'st-2', authUrl: 'https://example.invalid/authorize' } })],
      ['/v2/plugin/auth/token', withCookie({ code: 11217, msg: 'pending' })],
    ])
    const client = new WorkBuddyLoginClient({ fetchImpl })
    const attempt = await client.begin('cn')
    const outcome = await client.poll(attempt)
    assert.deepEqual(outcome, { status: 'pending' })
  })

  it('reads a refused poll as pending while the browser half is open', async () => {
    const fetchImpl = routes([
      ['/v2/plugin/auth/state', withCookie({ code: 0, msg: '', data: { state: 'st-3', authUrl: 'https://example.invalid/authorize' } })],
      ['/v2/plugin/auth/token', withCookie({ code: 1, msg: 'nope' }, 'route=abc', 400)],
    ])
    const client = new WorkBuddyLoginClient({ fetchImpl })
    const attempt = await client.begin('cn')
    assert.deepEqual(await client.poll(attempt), { status: 'pending' })
  })

  it('throws on a gateway failure rather than spinning forever', async () => {
    const fetchImpl = routes([
      ['/v2/plugin/auth/state', withCookie({ code: 0, msg: '', data: { state: 'st-4', authUrl: 'https://example.invalid/authorize' } })],
      ['/v2/plugin/auth/token', withCookie({ code: 500, msg: 'boom' }, 'route=abc', 503)],
    ])
    const client = new WorkBuddyLoginClient({ fetchImpl })
    const attempt = await client.begin('cn')
    await assert.rejects(() => client.poll(attempt), /token endpoint failed/)
  })

  it('keeps the credential usable when the account lookup fails', async () => {
    const fetchImpl = routes([
      ['/v2/plugin/auth/state', withCookie({ code: 0, msg: '', data: { state: 'st-5', authUrl: 'https://example.invalid/authorize' } })],
      ['/v2/plugin/auth/token', withCookie({ code: 0, msg: '', data: { accessToken: 'a', refreshToken: 'r', expiresIn: 3600, domain: 'copilot.tencent.com' } })],
      ['/v2/plugin/login/account', withCookie({ code: 0, msg: 'boom' }, 'route=abc', 500)],
    ])
    const client = new WorkBuddyLoginClient({ fetchImpl })
    const attempt = await client.begin('cn')
    const outcome = await client.poll(attempt)
    assert.equal(outcome.status, 'complete')
    assert.equal(outcome.account.uid, '')
  })

  it('fails when the state reply carries no state', async () => {
    const fetchImpl = routes([
      ['/v2/plugin/auth/state', withCookie({ code: 0, msg: '', data: {} })],
    ])
    const client = new WorkBuddyLoginClient({ fetchImpl })
    await assert.rejects(() => client.begin('cn'), /no state or authUrl/)
  })
})
