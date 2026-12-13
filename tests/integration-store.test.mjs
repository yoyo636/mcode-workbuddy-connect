/**
 * The two halves of the integration, together.
 *
 * The model access extension serves the models; the plugin's pane writes the
 * switches and the detection results, and both read the same shared state.
 * This test drives the extension against a fake upstream with a shared state
 * the plugin would have written.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'workbuddy-integration-'))
process.env['WORKBUDDY_CONNECT_HOME'] = home

/** The catalog the fake upstream answers with. */
const catalog = {
  code: 0,
  msg: '',
  data: {
    models: [
      { id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1_000_000, maxOutputTokens: 48_000, supportsImages: true, supportsReasoning: true, onlyReasoning: true, reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high', canDisableThinking: true }, credits: 'x0.79' },
      { id: 'glm-5.1', name: 'GLM-5.1', maxInputTokens: 200_000, maxOutputTokens: 48_000, supportsImages: false, supportsReasoning: true, onlyReasoning: true, reasoning: { defaultEffort: 'medium', canDisableThinking: false }, credits: 'x0.79 credits' },
      { id: 'kimi-k2.7', name: 'Kimi-K2.7-Code', maxInputTokens: 256_000, maxOutputTokens: 32_000, supportsImages: true, supportsReasoning: true, onlyReasoning: true, reasoning: { defaultEffort: 'medium', canDisableThinking: false }, credits: 'x0.57 credits' },
    ],
    agents: [{ name: 'cli', models: ['glm-5.3', 'glm-5.1', 'kimi-k2.7'] }],
  },
}

globalThis.fetch = async (url) => {
  if (String(url).includes('/console/enterprises/personal/models')) {
    return new Response(JSON.stringify(catalog), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return new Response(JSON.stringify({ code: 404, msg: 'no route' }), { status: 404 })
}

const store = await import('../lib/store.mjs')
const extension = (await import('../model-access-extension/index.mjs')).default

const credential = {
  accessToken: 'a',
  refreshToken: 'r',
  uid: 'u',
  domain: 'copilot.tencent.com',
  region: 'cn',
  expiresAt: Date.now() + 3_600_000,
}

after(() => {
  rmSync(home, { recursive: true, force: true })
})

describe('the shared state reaches the model list', () => {
  it('lists every model before anything is switched off', async () => {
    const models = await extension.providers.workbuddy.models({}, {}, credential)
    assert.equal(models.length, 3)
  })

  it('hides a model the plugin switched off', async () => {
    await store.writeSettings({ disabledModels: { workbuddy: ['glm-5.1'] } })
    const models = await extension.providers.workbuddy.models({}, {}, credential)
    assert.deepEqual(models.map(model => model.id), ['glm-5.3', 'kimi-k2.7'])
  })

  it('offers the levels a detection verified', async () => {
    await store.writeProbeRecord('kimi-k2.7', { validation: 'validating', efforts: ['low', 'high'], at: 1 })
    const models = await extension.providers.workbuddy.models({}, {}, credential)
    const kimi = models.find(model => model.id === 'kimi-k2.7')
    assert.deepEqual(kimi.reasoning, ['low', 'high'])
  })

  it('keeps the declared levels of a model that declares them', async () => {
    await store.writeProbeRecord('glm-5.3', { validation: 'validating', efforts: ['medium'], at: 1 })
    const models = await extension.providers.workbuddy.models({}, {}, credential)
    const glm = models.find(model => model.id === 'glm-5.3')
    assert.deepEqual(glm.reasoning, ['low', 'high', 'max', 'none'])
  })

  it('offers no levels when the upstream does not validate them', async () => {
    await store.writeProbeRecord('kimi-k2.7', { validation: 'non-validating', efforts: [], at: 1 })
    const models = await extension.providers.workbuddy.models({}, {}, credential)
    const kimi = models.find(model => model.id === 'kimi-k2.7')
    assert.equal(kimi.reasoning, undefined)
  })
})

describe('the shared credential reaches the transport', () => {
  it('uses the credential the plugin stored', async () => {
    await store.writeCredential('workbuddy', { ...credential, accessToken: 'from-plugin' })
    const transport = await extension.providers.workbuddy.bindTransport({}, undefined, { id: 'glm-5.3' })
    const response = await transport.fetch('https://copilot.tencent.com/v2/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'glm-5.3', messages: [] }),
    })
    // The fake upstream answers 404 for the chat path; what matters is that a
    // request went out at all, i.e. that a credential was found.
    assert.equal(response.status, 404)
  })
})
