/**
 * The WorkBuddy provider entry in MiniMax Code's `config.yaml`.
 *
 * MiniMax Code reads its providers from `~/.minimax/config.yaml`. A provider
 * that names `@ai-sdk/openai-compatible` is served over the
 * `openai-completions` transport, so the entry points at the local proxy and
 * the host speaks to WorkBuddy natively — no model access extension involved.
 *
 * The file is edited line by line rather than re-serialized: the host writes
 * its own keys (and keeps comments) in that file, and a wholesale rewrite
 * would throw away whatever else lives there.
 */

import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** The provider id this project owns. */
export const PROVIDER_ID = 'workbuddy'

/** Where the host keeps its configuration. */
export function configPath() {
  return join(homedir(), '.minimax', 'config.yaml')
}

/** A YAML scalar. */
function scalar(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  if (value === null || value === undefined) return 'null'
  // Double-quoted YAML is JSON-compatible, so the host's parser reads it back
  // exactly as written — no escaping rules to get wrong.
  return JSON.stringify(String(value))
}

/** Render a value as YAML lines at the given indent. */
function render(value, indent) {
  const pad = ' '.repeat(indent)
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}[]`]
    const lines = []
    for (const item of value) {
      if (item !== null && typeof item === 'object') {
        const nested = render(item, indent + 2)
        lines.push(`${pad}- ${nested[0].slice(indent + 2)}`)
        lines.push(...nested.slice(1))
      } else {
        lines.push(`${pad}- ${scalar(item)}`)
      }
    }
    return lines
  }
  if (value !== null && typeof value === 'object') {
    const lines = []
    for (const [key, item] of Object.entries(value)) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length > 0) {
        lines.push(`${pad}${key}:`)
        lines.push(...render(item, indent + 2))
        continue
      }
      if (Array.isArray(item) && item.length > 0) {
        lines.push(`${pad}${key}:`)
        lines.push(...render(item, indent + 2))
        continue
      }
      if (Array.isArray(item)) {
        lines.push(`${pad}${key}: []`)
        continue
      }
      lines.push(`${pad}${key}: ${scalar(item)}`)
    }
    return lines
  }
  return [`${pad}${scalar(value)}`]
}

/**
 * The provider entry, as data.
 *
 * `models` is the upstream catalog: every model gets its display name (with
 * the rate), its modalities, its window and its thinking levels.
 */
export function buildProviderEntry({ baseUrl, apiKey, models }) {
  const table = {}
  for (const model of models) {
    const levels = model.reasoningLevels ?? []
    table[model.id] = {
      name: model.name,
      attachment: model.supportsImages === true,
      reasoning: levels.length > 0,
      tool_call: true,
      temperature: true,
      modalities: {
        input: model.supportsImages === true ? ['text', 'image'] : ['text'],
        output: ['text'],
      },
      limit: {
        context: model.contextWindow,
        output: model.maxTokens,
      },
      ...(levels.length === 0
        ? {}
        : {
            // 'default' leads the list, as the host's own catalog does: the
            // host's global default is `default`, and an effort it does not
            // accept leaves the model without a thinking level at all.
            thinking: {
              effortOptions: ['default', ...levels],
              defaultEffort: 'default',
            },
          }),
    }
  }
  return {
    name: 'WorkBuddy',
    npm: '@ai-sdk/openai-compatible',
    // The dialect the host should speak. Without it the host falls back to the
    // Anthropic dialect (the managed MiniMax provider is Anthropic), and a
    // provider that only answers OpenAI would 404.
    api: 'openai-completions',
    options: {
      apiKey,
      baseURL: baseUrl,
    },
    models: table,
  }
}

/** The entry as the YAML lines that belong under `provider:`. */
export function renderProviderBlock(id, entry) {
  const lines = render(entry, 4)
  return [`  ${id}:`, ...lines]
}

/**
 * Put a provider block into a YAML document, replacing the previous one.
 *
 * The document is edited as text: the `provider:` map keeps its other entries
 * and everything outside it is left untouched.
 */
export function upsertProvider(text, id, block) {
  const lines = text.split('\n')
  const providerIndex = lines.findIndex(line => /^provider:\s*(#.*)?$/u.test(line))
  if (providerIndex < 0) {
    const out = [...lines]
    while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
    out.push('', 'provider:', ...block, '')
    return out.join('\n')
  }

  // The extent of the `provider:` map: every following indented line.
  let end = providerIndex + 1
  while (end < lines.length && (lines[end].trim() === '' || /^[\s]/u.test(lines[end]))) end += 1

  // The previous block of this provider, if there is one.
  const key = `  ${id}:`
  let start = -1
  for (let index = providerIndex + 1; index < end; index += 1) {
    if (lines[index].startsWith(key)) {
      start = index
      break
    }
  }

  if (start < 0) {
    lines.splice(end, 0, ...block)
    return lines.join('\n')
  }

  let stop = start + 1
  while (stop < end && (lines[stop].trim() === '' || /^ {4}/u.test(lines[stop]))) stop += 1
  // The blank lines that followed the old block belong to it, not to the map.
  while (stop > start + 1 && lines[stop - 1].trim() === '') stop -= 1
  lines.splice(start, stop - start, ...block)
  return lines.join('\n')
}

/**
 * The port the host's configuration already points at for one provider.
 *
 * The host owns that file once it has read a provider: it keeps the entry in
 * its own state and rewrites the file from it, so an external edit of the
 * base URL is reverted. The port is therefore read back and served on, rather
 * than changed.
 */
export async function configuredPort(id = PROVIDER_ID) {
  const text = await readFile(configPath(), 'utf8').catch(() => '')
  const match = text.match(new RegExp(`^ {2}${id}:[\\s\\S]*?baseURL: (http://127\\.0\\.0\\.1):(\\d+)`, 'mu'))
  if (match === null) return undefined
  const port = Number(match[2])
  return Number.isInteger(port) && port > 0 ? port : undefined
}

/**
 * Write the provider entry into the host's configuration.
 *
 * A backup is kept next to the file: the host owns that file, and a manual
 * edit that went wrong must be recoverable.
 */
export async function writeProvider({ path = configPath(), id = PROVIDER_ID, entry }) {
  const original = await readFile(path, 'utf8').catch(() => '')
  const updated = upsertProvider(original, id, renderProviderBlock(id, entry))
  if (updated === original) return { changed: false, path }
  await mkdir(dirname(path), { recursive: true })
  await copyFile(path, `${path}.bak`).catch(() => {})
  await writeFile(path, updated)
  return { changed: true, path }
}

/** The provider entry currently in the host's configuration, if any. */
export async function readProvider({ path = configPath(), id = PROVIDER_ID }) {
  const text = await readFile(path, 'utf8').catch(() => '')
  const lines = text.split('\n')
  const providerIndex = lines.findIndex(line => /^provider:\s*(#.*)?$/u.test(line))
  if (providerIndex < 0) return undefined
  const key = `  ${id}:`
  const start = lines.findIndex((line, index) => index > providerIndex && line.startsWith(key))
  if (start < 0) return undefined
  const collected = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    if (!/^ {4}/u.test(line)) break
    collected.push(line)
  }
  return collected.join('\n')
}
