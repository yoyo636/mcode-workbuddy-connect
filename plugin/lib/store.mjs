/**
 * The shared state of the WorkBuddy integration.
 *
 * One directory holds everything that must survive a restart and be seen by
 * both halves of the integration:
 *
 * - the model access extension (which serves the models), and
 * - the MiniMax Code plugin (whose pane shows the account, the balance, the
 *   model switches, the effort detections and the check-in log).
 *
 * The plugin writes; the extension reads. The extension's own credential copy
 * stays in the host's keychain, and the host's copy stays authoritative — the
 * file here is the shared memory both sides agree on.
 *
 * The location is `~/.minimax/workbuddy-connect/`, overridable with
 * `WORKBUDDY_CONNECT_HOME`.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The directory the shared state lives in. */
export function storeDir() {
  const override = process.env['WORKBUDDY_CONNECT_HOME']
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  return join(homedir(), '.minimax', 'workbuddy-connect')
}

/** The file names inside the state directory. */
export const FILES = Object.freeze({
  credentials: 'credentials.json',
  settings: 'settings.json',
  probe: 'probe.json',
  checkinLog: 'checkin-log.json',
  catalog: 'catalog.json',
})

/** The two realms, and the provider id each one uses. */
export const PROVIDERS = Object.freeze(['workbuddy', 'workbuddy-ai'])

/** Read one JSON file, or the fallback when it is absent or unreadable. */
export async function readJson(name, fallback) {
  try {
    const parsed = JSON.parse(await readFile(join(storeDir(), name), 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : fallback
  } catch {
    return fallback
  }
}

/** Write one JSON file, creating the directory when it is not there yet. */
export async function writeJson(name, value) {
  const dir = storeDir()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(join(dir, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

/** The credentials of both realms, as the shared file holds them. */
export async function readCredentials() {
  const stored = await readJson(FILES.credentials, {})
  const result = {}
  for (const provider of PROVIDERS) {
    const entry = stored[provider]
    result[provider] = typeof entry === 'object' && entry !== null && !Array.isArray(entry) ? entry : undefined
  }
  return result
}

/** The shared credential of one realm, when there is one. */
export async function readCredential(providerId) {
  return (await readCredentials())[providerId]
}

/** Store the credential of one realm. */
export async function writeCredential(providerId, payload) {
  const stored = await readJson(FILES.credentials, {})
  stored[providerId] = payload
  await writeJson(FILES.credentials, stored)
}

/** Forget the credential of one realm. */
export async function clearCredential(providerId) {
  const stored = await readJson(FILES.credentials, {})
  delete stored[providerId]
  await writeJson(FILES.credentials, stored)
}

/** The default settings. */
export function defaultSettings() {
  return {
    disabledModels: { workbuddy: [], 'workbuddy-ai': [] },
    checkin: { enabled: true, hour: 10, minute: 0 },
    probeConsent: false,
  }
}

/** The current settings, with the defaults filled in. */
export async function readSettings() {
  const stored = await readJson(FILES.settings, {})
  const defaults = defaultSettings()
  const disabled = typeof stored.disabledModels === 'object' && stored.disabledModels !== null ? stored.disabledModels : {}
  const checkin = typeof stored.checkin === 'object' && stored.checkin !== null ? stored.checkin : {}
  return {
    disabledModels: {
      workbuddy: Array.isArray(disabled.workbuddy) ? disabled.workbuddy : [],
      'workbuddy-ai': Array.isArray(disabled['workbuddy-ai']) ? disabled['workbuddy-ai'] : [],
    },
    checkin: {
      enabled: checkin.enabled !== false,
      hour: typeof checkin.hour === 'number' ? checkin.hour : defaults.checkin.hour,
      minute: typeof checkin.minute === 'number' ? checkin.minute : defaults.checkin.minute,
    },
    probeConsent: stored.probeConsent === true,
  }
}

/** Merge a patch into the settings. */
export async function writeSettings(patch) {
  const current = await readSettings()
  const next = {
    ...current,
    ...patch,
    disabledModels: { ...current.disabledModels, ...(patch?.disabledModels ?? {}) },
    checkin: { ...current.checkin, ...(patch?.checkin ?? {}) },
  }
  await writeJson(FILES.settings, next)
  return next
}

/** The model ids switched off for one realm. */
export async function readDisabledModels(providerId) {
  const settings = await readSettings()
  return settings.disabledModels[providerId] ?? []
}

/** The effort-detection records, keyed by model id. */
export async function readProbeRecords() {
  return await readJson(FILES.probe, {})
}

/** One model's effort-detection record. */
export async function readProbeRecord(modelId) {
  const records = await readProbeRecords()
  const record = records[modelId]
  return typeof record === 'object' && record !== null && !Array.isArray(record) ? record : undefined
}

/** Store one model's effort-detection record. */
export async function writeProbeRecord(modelId, record) {
  const records = await readProbeRecords()
  records[modelId] = record
  await writeJson(FILES.probe, records)
}

/** Forget every effort-detection record (used when an account changes). */
export async function clearProbeRecords() {
  await writeJson(FILES.probe, {})
}

/** The check-in log of one realm. */
export async function readCheckinLog(providerId) {
  const stored = await readJson(FILES.checkinLog, {})
  const entries = stored[providerId]
  return Array.isArray(entries) ? entries : []
}

/** Append one entry to a realm's check-in log. */
export async function appendCheckinLog(providerId, entry) {
  const stored = await readJson(FILES.checkinLog, {})
  const entries = Array.isArray(stored[providerId]) ? stored[providerId] : []
  entries.unshift(entry)
  stored[providerId] = entries.slice(0, 200)
  await writeJson(FILES.checkinLog, stored)
}

/** The last catalog fetched per realm. */
export async function readCatalog() {
  return await readJson(FILES.catalog, {})
}

/** Remember the catalog of one realm. */
export async function writeCatalog(providerId, catalog) {
  const stored = await readCatalog()
  stored[providerId] = catalog
  await writeJson(FILES.catalog, stored)
}
