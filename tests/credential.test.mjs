import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  identityOf,
  needsRefresh,
  parseCredentialDocument,
  payloadAfterRefresh,
  payloadFromLogin,
  resolveRegion,
} from '../model-access-extension/lib/credential.mjs'

describe('credential documents', () => {
  it('reads the nested cross-tool layout', () => {
    const payload = parseCredentialDocument(JSON.stringify({
      auth: { accessToken: 'a', refreshToken: 'r', expiresAt: 1794051445, domain: 'copilot.tencent.com' },
      account: { uid: 'u-1', nickname: 'Ann', enterpriseId: 'e-1' },
      region: 'cn',
    }))
    assert.equal(payload.accessToken, 'a')
    assert.equal(payload.refreshToken, 'r')
    assert.equal(payload.expiresAt, 1794051445 * 1000)
    assert.equal(payload.uid, 'u-1')
    assert.equal(payload.nickname, 'Ann')
    assert.equal(payload.enterpriseId, 'e-1')
    assert.equal(payload.region, 'cn')
  })

  it('reads a flat hand-written document', () => {
    const payload = parseCredentialDocument(JSON.stringify({
      accessToken: 'a', refreshToken: 'r', expiresAt: 1794051445, domain: 'copilot.tencent.com', uid: 'u-2',
    }))
    assert.equal(payload.accessToken, 'a')
    assert.equal(payload.uid, 'u-2')
    assert.equal(payload.domain, 'copilot.tencent.com')
  })

  it('accepts the realm under either spelling', () => {
    const nested = parseCredentialDocument(JSON.stringify({ auth: { accessToken: 'a', realm: 'global' } }))
    assert.equal(nested.region, 'global')
    const top = parseCredentialDocument(JSON.stringify({ accessToken: 'a', region: 'global' }))
    assert.equal(top.region, 'global')
  })

  it('refuses a document without an access token', () => {
    assert.equal(parseCredentialDocument(JSON.stringify({ refreshToken: 'r' })), undefined)
    assert.equal(parseCredentialDocument('not json'), undefined)
    assert.equal(parseCredentialDocument('[]'), undefined)
  })
})

describe('realm of a credential', () => {
  it('follows the explicit region first', () => {
    assert.equal(resolveRegion('global', ''), 'global')
  })

  it('falls back to the domain', () => {
    assert.equal(resolveRegion(undefined, 'workbuddy.ai'), 'global')
    assert.equal(resolveRegion(undefined, 'copilot.tencent.com'), 'cn')
  })
})

describe('expiry', () => {
  it('refreshes a credential without an expiry', () => {
    assert.equal(needsRefresh({}), true)
    assert.equal(needsRefresh({ expiresAt: 0 }), true)
  })

  it('refreshes inside the margin', () => {
    assert.equal(needsRefresh({ expiresAt: Date.now() + 60_000 }), true)
    assert.equal(needsRefresh({ expiresAt: Date.now() + 3_600_000 }), false)
  })

  it('applies a refresh outcome', () => {
    const refreshed = payloadAfterRefresh(
      { accessToken: 'old', refreshToken: 'r1', expiresAt: 1, uid: 'u' },
      { accessToken: 'new', refreshToken: 'r2', expiresInSec: 3600 },
    )
    assert.equal(refreshed.accessToken, 'new')
    assert.equal(refreshed.refreshToken, 'r2')
    assert.equal(refreshed.uid, 'u')
    assert.ok(refreshed.expiresAt > Date.now())
  })
})

describe('login payload', () => {
  it('carries the tokens, the identity and the realm', () => {
    const payload = payloadFromLogin(
      { accessToken: 'a', refreshToken: 'r', expiresInSec: 3600, domain: 'copilot.tencent.com' },
      { uid: 'u-1', nickname: 'Ann', enterpriseId: 'e-1' },
      'cn',
    )
    assert.equal(payload.accessToken, 'a')
    assert.equal(payload.refreshToken, 'r')
    assert.equal(payload.uid, 'u-1')
    assert.equal(payload.nickname, 'Ann')
    assert.equal(payload.enterpriseId, 'e-1')
    assert.equal(payload.region, 'cn')
    assert.ok(payload.expiresAt > Date.now())
  })

  it('reads the realm off the domain the upstream answered with', () => {
    const payload = payloadFromLogin(
      { accessToken: 'a', refreshToken: '', expiresInSec: 0, domain: 'workbuddy.ai' },
      { uid: '' },
      'global',
    )
    assert.equal(payload.region, 'global')
    assert.equal('expiresAt' in payload, false)
  })
})

describe('identity', () => {
  it('names the account without carrying anything secret', () => {
    const identity = identityOf('workbuddy', { uid: 'user-1234', nickname: 'Ann' })
    assert.equal(identity.providerId, 'workbuddy')
    assert.equal(identity.subject, 'user-1234')
    assert.equal(identity.accountMasked, 'A***n')
    assert.equal(identity.tenant, 'personal')
    assert.equal(JSON.stringify(identity).includes('user-1234'), true)
  })

  it('falls back to the provider name when the account is anonymous', () => {
    const identity = identityOf('workbuddy', {})
    assert.equal(identity.subject, 'workbuddy')
    assert.equal('accountMasked' in identity, false)
  })
})
