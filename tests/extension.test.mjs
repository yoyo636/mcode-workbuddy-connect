/**
 * The package contract.
 *
 * These checks mirror the rules the MiniMax Code host enforces when it loads a
 * model access extension: the manifest's shape, and the requirement that the
 * handler table match the manifest exactly — no missing entries, no extra
 * ones.
 */

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// The shared state goes to a scratch directory, so the suite never reads or
// writes the user's own.
process.env['WORKBUDDY_CONNECT_HOME'] = mkdtempSync(join(tmpdir(), 'workbuddy-extension-'))

const extension = (await import('../model-access-extension/index.mjs')).default

const here = dirname(fileURLToPath(import.meta.url))
const manifestPath = join(here, '..', 'model-access-extension', 'model-access.json')
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))

const ID = /^[a-z][a-z0-9-]{0,63}$/u
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9-]*$/u
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u
const LOGIN_KINDS = ['browser-pkce', 'device-code', 'secret-form', 'cli']

describe('manifest', () => {
  it('declares the fields the host requires', () => {
    for (const key of ['schemaVersion', 'name', 'version', 'entry', 'engines', 'trust', 'platforms', 'providers', 'sources']) {
      assert.ok(key in manifest, `manifest is missing ${key}`)
    }
    assert.equal(manifest.schemaVersion, 2)
    assert.equal(manifest.trust, 'native-code')
    assert.equal(manifest.engines.mcodeSdk, '^2')
    assert.match(manifest.engines.desktop, /^>=\d+\.\d+\.\d+$/)
  })

  it('names the package and the entry the way the loader expects', () => {
    assert.match(manifest.name, PACKAGE_NAME)
    assert.match(manifest.version, VERSION)
    assert.match(manifest.entry, /^\.\/[A-Za-z0-9_./-]+\.mjs$/u)
    assert.ok(manifest.entry.startsWith('./'))
    assert.ok(manifest.entry.endsWith('.mjs'))
  })

  it('names every provider and source with a valid id', () => {
    for (const provider of manifest.providers) {
      assert.match(provider.id, ID)
      assert.equal(Number.isSafeInteger(provider.credentialSchema), true)
      assert.ok(provider.credentialSchema >= 1)
      assert.ok(provider.credentialKinds.length > 0)
    }
    for (const source of manifest.sources) {
      assert.match(source.id, ID)
      assert.match(source.hostAgentId, ID)
      assert.ok(Object.keys(source.capabilities).length > 0)
    }
  })

  it('declares the login methods with a known kind', () => {
    for (const source of manifest.sources) {
      for (const method of source.capabilities.login?.methods ?? []) {
        assert.ok(LOGIN_KINDS.includes(method.kind))
        assert.match(method.id, ID)
        assert.ok(method.targets.length > 0)
      }
    }
  })

  it('serves the two realms as two providers', () => {
    const ids = manifest.providers.map(provider => provider.id)
    assert.deepEqual(ids, ['workbuddy', 'workbuddy-ai'])
    assert.deepEqual(manifest.sources.map(source => source.id), ['workbuddy', 'workbuddy-ai'])
  })

  it('points the presentation at assets that exist', async () => {
    for (const group of Object.values(manifest.presentation ?? {})) {
      for (const entry of Object.values(group)) {
        if (entry.icon === undefined) continue
        assert.match(entry.icon, /^\.\/[A-Za-z0-9_./-]+\.(?:png|jpe?g|webp)$/u)
        await readFile(join(here, '..', 'model-access-extension', entry.icon))
      }
    }
  })
})

describe('handler table', () => {
  it('matches the manifest exactly', () => {
    assert.deepEqual(Object.keys(extension.providers).sort(), manifest.providers.map(p => p.id).sort())
    assert.deepEqual(Object.keys(extension.sources).sort(), manifest.sources.map(s => s.id).sort())
  })

  it('provides exactly the handlers each provider may declare', () => {
    const allowed = new Set(['models', 'bindTransport', 'classifyError', 'resolveOwned', 'usage', 'renewOwned', 'forceRenewOwned', 'forget'])
    for (const provider of manifest.providers) {
      const handlers = extension.providers[provider.id]
      for (const key of Object.keys(handlers)) {
        assert.ok(allowed.has(key), `${provider.id} declares an unknown handler ${key}`)
        assert.equal(typeof handlers[key], 'function')
      }
      for (const key of ['models', 'bindTransport', 'classifyError', 'resolveOwned']) {
        assert.equal(typeof handlers[key], 'function', `${provider.id} is missing ${key}`)
      }
    }
  })

  it('provides exactly the handlers each source may declare', () => {
    for (const source of manifest.sources) {
      const handlers = extension.sources[source.id]
      assert.deepEqual(Object.keys(handlers), Object.keys(source.capabilities))
      const login = handlers.login
      assert.deepEqual(
        Object.keys(login).sort(),
        source.capabilities.login.methods.map(method => method.id).sort(),
      )
      for (const method of Object.values(login)) {
        assert.deepEqual(Object.keys(method), ['begin'])
        assert.equal(typeof method.begin, 'function')
      }
    }
  })
})

describe('handler behaviour', () => {
  it('classifies an upstream failure the way the host expects', async () => {
    const classify = extension.providers.workbuddy.classifyError
    const credit = classify({ status: 429, body: '{"code":14018,"msg":"Credits exhausted."}' })
    assert.equal(credit.category, 'quota')
    assert.equal(credit.retryable, false)

    const rate = classify({ status: 429, body: '{"msg":"too many requests"}' })
    assert.equal(rate.category, 'rate-limit')
    assert.equal(rate.retryable, true)

    const unauthorized = classify({ status: 401, body: '' })
    assert.equal(unauthorized.category, 'credential')
    assert.equal(unauthorized.retryable, true)

    for (const result of [credit, rate, unauthorized]) {
      assert.equal(typeof result.category, 'string')
      assert.equal(typeof result.code, 'string')
      assert.equal(typeof result.retryable, 'boolean')
    }
  })

  it('binds a transport that speaks the host’s OpenAI dialect', async () => {
    const transport = await extension.providers.workbuddy.bindTransport(
      { dataDir: undefined },
      { payload: { accessToken: 'a', refreshToken: 'r', uid: 'u', domain: 'copilot.tencent.com', region: 'cn', expiresAt: Date.now() + 3_600_000 } },
      { id: 'glm-5.3' },
    )
    assert.equal(transport.api, 'openai-completions')
    assert.equal(transport.modelId, 'glm-5.3')
    assert.match(transport.baseUrl, /^https:\/\//)
    assert.equal(typeof transport.fetch, 'function')
  })

  it('serves the international realm from its own host', async () => {
    const transport = await extension.providers['workbuddy-ai'].bindTransport(
      { dataDir: undefined },
      { payload: { accessToken: 'a', refreshToken: 'r', uid: 'u', domain: 'workbuddy.ai', region: 'global', expiresAt: Date.now() + 3_600_000 } },
      { id: 'glm-5.3' },
    )
    assert.equal(transport.baseUrl, 'https://www.workbuddy.ai/console')
  })
})

describe('degradation without a credential', () => {
  it('still lists the static roster before the first sign-in', async () => {
    const models = await extension.providers.workbuddy.models({ dataDir: undefined }, { providerId: 'workbuddy' }, undefined)
    assert.ok(models.length > 0)
    assert.equal(models[0].api, 'openai-completions')
  })

  it('binds an anonymous transport rather than refusing to bind', async () => {
    const transport = await extension.providers.workbuddy.bindTransport({ dataDir: undefined }, undefined, { id: 'glm-5.3' })
    assert.equal(transport.modelId, 'glm-5.3')
    assert.equal(typeof transport.fetch, 'function')
  })

  it('reports an unknown balance rather than a wrong one', async () => {
    const usage = await extension.providers.workbuddy.usage({ dataDir: undefined }, { providerId: 'workbuddy' }, undefined)
    assert.equal(usage.status, 'unknown')
    assert.equal(typeof usage.queriedAt, 'number')
  })
})
