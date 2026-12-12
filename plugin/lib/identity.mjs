/**
 * The client identity WorkBuddy requests present as.
 *
 * Chat requests carry the User-Agent shape the official desktop client
 * composes — `WorkBuddy/<v> <product>/<v> CLI/<cli>` — where the product
 * token names the app that owns the region's requests: `WorkBuddy` for CN,
 * `WorkBuddy AI` for international. Versions come from the installed App when
 * it can be read, degrade to a compiled-in constant, and a CLI version that
 * does not resolve drops the `CLI/…` token rather than inventing one.
 *
 * Ported from masknull/dsh-workbuddy-connect (MIT).
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { REGION_CN, REGION_GLOBAL } from './protocol.mjs'

/** Compiled-in CN fallback for the `WorkBuddy/<v>` tokens. */
export const FALLBACK_CN_APP_VERSION = '5.5.6'

/** Compiled-in international fallback for the `WorkBuddy AI/<v>` tokens. */
export const FALLBACK_GLOBAL_APP_VERSION = '5.5.2'

/** Whether a value is an app version that may reach a header. */
export function validAppVersion(value) {
  return typeof value === 'string' && /^\d{1,6}(?:\.\d{1,6}){1,3}$/u.test(value)
}

/**
 * Whether a value is a CLI version that may reach a header.
 *
 * Tolerates a prerelease suffix (`2.137.1-rc.1`); anything with whitespace,
 * CR or LF never passes — the value is interpolated into an HTTP header.
 */
export function validCliVersion(value) {
  return typeof value === 'string' && /^\d{1,6}(?:\.\d{1,6}){1,3}(?:-[0-9A-Za-z.]+)?$/u.test(value)
}

/** macOS App-bundle roots, searched in order. */
function macAppRoots() {
  return ['/Applications', join(homedir(), 'Applications')]
}

/** The App bundle that serves a realm's requests. */
function bundleName(region) {
  return region === REGION_GLOBAL ? 'WorkBuddy AI.app' : 'WorkBuddy.app'
}

/**
 * Read `CFBundleShortVersionString` out of an `Info.plist`.
 *
 * Parsed as XML rather than shelled out to `plutil`: the extension runs with
 * the user's rights but without a shell guarantee, and the plist contains
 * several version-like keys where only this one is the release version.
 */
export async function readBundleVersion(plistPath) {
  let text
  try {
    text = await readFile(plistPath, 'utf8')
  } catch {
    return undefined
  }
  const key = '<key>CFBundleShortVersionString</key>'
  const at = text.indexOf(key)
  if (at < 0) return undefined
  const rest = text.slice(at + key.length)
  const open = rest.indexOf('<string>')
  const close = rest.indexOf('</string>')
  if (open < 0 || close < 0 || close < open) return undefined
  const version = rest.slice(open + '<string>'.length, close).trim()
  return validAppVersion(version) ? version : undefined
}

/**
 * The bundled agent CLI's real version, or undefined when it does not resolve.
 *
 * `cli/package.json` ships a `0.0.0` placeholder in `version` with the real
 * version in `publishConfig.customPackage.version`.
 */
export async function readCliVersion(bundle) {
  let document
  try {
    document = JSON.parse(await readFile(join(bundle, 'Contents', 'Resources', 'app.asar.unpacked', 'cli', 'package.json'), 'utf8'))
  } catch {
    return undefined
  }
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return undefined
  const declared = document['version']
  if (validCliVersion(declared) && declared !== '0.0.0') return declared
  const publishConfig = document['publishConfig']
  const customPackage = typeof publishConfig === 'object' && publishConfig !== null && !Array.isArray(publishConfig)
    ? publishConfig['customPackage']
    : undefined
  const custom = typeof customPackage === 'object' && customPackage !== null && !Array.isArray(customPackage)
    ? customPackage['version']
    : undefined
  return validCliVersion(custom) ? custom : undefined
}

/** The installed App bundle for a realm, or undefined when it is not installed. */
async function installedBundle(region) {
  if (process.platform !== 'darwin') return undefined
  const name = bundleName(region)
  for (const root of macAppRoots()) {
    const bundle = join(root, name)
    const version = await readBundleVersion(join(bundle, 'Contents', 'Info.plist'))
    if (version !== undefined) return { version, bundle }
  }
  return undefined
}

/**
 * Build the chat User-Agent for one region.
 *
 * Throws on an invalid version rather than interpolating one into a header.
 */
export function chatUserAgent(identity, region) {
  if (!validAppVersion(identity.clientVersion)) {
    throw new Error(`invalid client version for chat User-Agent: ${JSON.stringify(identity.clientVersion)}`)
  }
  if (identity.cliVersion !== undefined && !validCliVersion(identity.cliVersion)) {
    throw new Error(`invalid CLI version for chat User-Agent: ${JSON.stringify(identity.cliVersion)}`)
  }
  const product = region === REGION_GLOBAL ? 'WorkBuddy AI' : 'WorkBuddy'
  const parts = [`WorkBuddy/${identity.clientVersion}`, `${product}/${identity.clientVersion}`]
  if (identity.cliVersion !== undefined) parts.push(`CLI/${identity.cliVersion}`)
  return parts.join(' ')
}

/** The realm's compiled-in fallback identity: the desktop form, no CLI token. */
export function fallbackChatIdentity(region) {
  return { clientVersion: region === REGION_GLOBAL ? FALLBACK_GLOBAL_APP_VERSION : FALLBACK_CN_APP_VERSION }
}

/** The international catalog's User-Agent (`WorkBuddyAI/<version>`). */
export function appUserAgent(version) {
  if (!validAppVersion(version)) throw new Error(`invalid WorkBuddy AI version for User-Agent: ${JSON.stringify(version)}`)
  return `WorkBuddyAI/${version}`
}

const cache = new Map()

/**
 * Resolve the chat identity for one region.
 *
 * Installed App → compiled-in fallback. Never throws: a missing App, an
 * unreadable plist or a reader that throws outright all degrade to the
 * fallback, because identity resolution must never block a message.
 */
export async function resolveChatIdentity(region) {
  const cached = cache.get(region)
  if (cached !== undefined) return cached
  let identity
  try {
    const installed = await installedBundle(region)
    if (installed !== undefined && validAppVersion(installed.version)) {
      const cliVersion = await readCliVersion(installed.bundle)
      identity = {
        clientVersion: installed.version,
        ...cliVersion !== undefined && validCliVersion(cliVersion) ? { cliVersion } : {},
      }
    } else {
      identity = fallbackChatIdentity(region)
    }
  } catch {
    return fallbackChatIdentity(region)
  }
  cache.set(region, identity)
  return identity
}

/**
 * Resolve the international catalog's App version.
 *
 * Same installed → fallback chain, kept separate from the chat identity: the
 * catalog request must present the App-shaped User-Agent the gateway splits on.
 */
export async function resolveAppVersion() {
  try {
    const installed = await installedBundle(REGION_GLOBAL)
    if (installed !== undefined && validAppVersion(installed.version)) {
      return { version: installed.version, source: 'installed' }
    }
  } catch {
    // Fall through to the compiled-in constant.
  }
  return { version: FALLBACK_GLOBAL_APP_VERSION, source: 'fallback' }
}
