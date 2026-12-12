import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

/** A private state directory for the suite. */
const home = mkdtempSync(join(tmpdir(), 'workbuddy-store-'))
process.env['WORKBUDDY_CONNECT_HOME'] = home

const store = await import('../plugin/lib/store.mjs')

after(() => {
  rmSync(home, { recursive: true, force: true })
})

describe('shared state', () => {
  it('starts empty', async () => {
    assert.deepEqual(await store.readCredentials(), { workbuddy: undefined, 'workbuddy-ai': undefined })
    assert.deepEqual((await store.readSettings()).disabledModels, { workbuddy: [], 'workbuddy-ai': [] })
  })

  it('stores and reads a credential per realm', async () => {
    await store.writeCredential('workbuddy', { accessToken: 'a', refreshToken: 'r', expiresAt: 10, uid: 'u' })
    assert.equal((await store.readCredential('workbuddy')).accessToken, 'a')
    assert.equal(await store.readCredential('workbuddy-ai'), undefined)
  })

  it('forgets a credential', async () => {
    await store.clearCredential('workbuddy')
    assert.equal(await store.readCredential('workbuddy'), undefined)
  })

  it('fills the settings defaults in', async () => {
    const settings = await store.readSettings()
    assert.equal(settings.checkin.enabled, true)
    assert.equal(settings.checkin.hour, 10)
    assert.equal(settings.checkin.minute, 0)
    assert.equal(settings.probeConsent, false)
  })

  it('merges a settings patch without dropping the other realm', async () => {
    await store.writeSettings({ disabledModels: { workbuddy: ['glm-5.1'] } })
    await store.writeSettings({ disabledModels: { 'workbuddy-ai': ['hy3'] } })
    const settings = await store.readSettings()
    assert.deepEqual(settings.disabledModels.workbuddy, ['glm-5.1'])
    assert.deepEqual(settings.disabledModels['workbuddy-ai'], ['hy3'])
  })

  it('reads the disabled model ids of one realm', async () => {
    assert.deepEqual(await store.readDisabledModels('workbuddy'), ['glm-5.1'])
    assert.deepEqual(await store.readDisabledModels('workbuddy-ai'), ['hy3'])
  })

  it('keeps the check-in schedule when other settings change', async () => {
    await store.writeSettings({ checkin: { enabled: false, hour: 8, minute: 30 } })
    await store.writeSettings({ disabledModels: { workbuddy: [] } })
    const settings = await store.readSettings()
    assert.equal(settings.checkin.enabled, false)
    assert.equal(settings.checkin.hour, 8)
    assert.equal(settings.checkin.minute, 30)
  })

  it('keeps the effort-detection records', async () => {
    await store.writeProbeRecord('glm-5.3', { validation: 'validating', efforts: ['low', 'high'], at: 5 })
    const record = await store.readProbeRecord('glm-5.3')
    assert.equal(record.validation, 'validating')
    assert.deepEqual(record.efforts, ['low', 'high'])
    await store.clearProbeRecords()
    assert.equal(await store.readProbeRecord('glm-5.3'), undefined)
  })

  it('keeps the check-in log newest first', async () => {
    await store.appendCheckinLog('workbuddy', { date: '2026-01-01', status: 'claimed', amount: 5 })
    await store.appendCheckinLog('workbuddy', { date: '2026-01-02', status: 'claimed', amount: 7 })
    const log = await store.readCheckinLog('workbuddy')
    assert.equal(log[0].date, '2026-01-02')
    assert.equal(log.length, 2)
    assert.deepEqual(await store.readCheckinLog('workbuddy-ai'), [])
  })
})
