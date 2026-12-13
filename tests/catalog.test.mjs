import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  displaySuffix,
  reasoningLevels,
  toModelEntry,
} from '../model-access-extension/lib/catalog.mjs'

describe('display suffix', () => {
  it('shows the rate and the badges', () => {
    const suffix = displaySuffix({ billing: { credits: 'x0.79 credits', badges: ['限时免费'] } })
    assert.equal(suffix, 'x0.79 · 限时免费')
  })

  it('says the price is unknown rather than quoting a lapsed rate', () => {
    const suffix = displaySuffix({ billing: { rateUnknown: true, credits: 'x0.00' } })
    assert.equal(suffix, '价格未知')
  })

  it('is absent when the row carries neither', () => {
    assert.equal(displaySuffix({ billing: { free: false } }), undefined)
  })
})

describe('reasoning levels', () => {
  it('offers the upstream’s declared set', () => {
    const levels = reasoningLevels({
      reasoning: { supports: true, supportedEfforts: ['low', 'high', 'max'], canDisableThinking: true },
    })
    assert.deepEqual(levels, ['low', 'high', 'max', 'none'])
  })

  it('offers no control for a model that declares no set', () => {
    const levels = reasoningLevels({ reasoning: { supports: true, defaultEffort: 'high' } })
    assert.equal(levels, undefined)
  })

  it('offers no control for a model that does not reason', () => {
    assert.equal(reasoningLevels({ reasoning: { supports: false } }), undefined)
    assert.equal(reasoningLevels({}), undefined)
  })
})

describe('model entry', () => {
  const model = {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    contextWindow: 1_000_000,
    maxTokens: 48_000,
    supportsImages: true,
    reasoning: { supports: true, onlyReasoning: true, supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high', canDisableThinking: true },
    billing: { credits: 'x0.79', free: false },
  }

  it('maps an upstream row onto the host’s model entry', () => {
    const entry = toModelEntry(model)
    assert.equal(entry.id, 'glm-5.3')
    assert.equal(entry.api, 'openai-completions')
    assert.equal(entry.name, 'GLM-5.3 · x0.79')
    assert.equal(entry.contextWindow, 1_000_000)
    assert.equal(entry.maxOutputTokens, 48_000)
    assert.deepEqual(entry.input, ['text', 'image'])
    assert.deepEqual(entry.reasoning, ['low', 'high', 'max', 'none'])
    assert.equal(entry.tools, true)
    assert.equal(entry.creditMultiplier, 0.79)
  })

  it('declares a text-only model as such', () => {
    const entry = toModelEntry({ ...model, supportsImages: false })
    assert.deepEqual(entry.input, ['text'])
  })

  it('quotes no multiplier for a rate it cannot stand behind', () => {
    const entry = toModelEntry({ ...model, billing: { rateUnknown: true, credits: 'x0.00', free: false } })
    assert.equal('creditMultiplier' in entry, false)
    assert.equal(entry.name, 'GLM-5.3 · 价格未知')
  })
})
