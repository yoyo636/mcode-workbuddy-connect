/**
 * Load the MiniMax Code host's own model-access SDK from the installed app.
 *
 * The SDK lives inside `MiniMax Code.app`'s asar, which Node cannot import
 * directly. This module reads the asar header, extracts the two files the
 * contract lives in, and imports them from a cache directory — so the package
 * is validated by the host's own parser rather than by a copy of its rules.
 *
 * When the app is not installed, `loadSdk()` returns undefined and the
 * caller falls back to the local checks.
 */

import { closeSync, existsSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Where the extracted SDK is cached. */
const CACHE_DIR = join(homedir(), '.cache', 'mcode-workbuddy-connect', 'sdk')

/** The asar of the installed MiniMax Code app. */
function asarPath() {
  const candidates = [
    '/Applications/MiniMax Code.app/Contents/Resources/app.asar',
    join(homedir(), 'Applications', 'MiniMax Code.app', 'Contents', 'Resources', 'app.asar'),
  ]
  return candidates.find(candidate => existsSync(candidate))
}

/** Read one file out of an asar. */
function readAsarFile(asar, path) {
  const fd = openSync(asar, 'r')
  try {
    // The asar header is a two-level pickle: a UInt32 header size at offset
    // 4, then the header pickle at offset 8, whose string payload starts
    // eight bytes into it. File offsets in the JSON are relative to
    // 8 + headerSize.
    const prefix = Buffer.alloc(16)
    readSync(fd, prefix, 0, 16, 0)
    const headerSize = prefix.readUInt32LE(4)
    const jsonLength = prefix.readUInt32LE(12)
    const header = Buffer.alloc(headerSize)
    readSync(fd, header, 0, headerSize, 8)
    const json = JSON.parse(header.toString('utf8').slice(8, 8 + jsonLength))
    let node = json
    for (const segment of path.split('/').filter(Boolean)) {
      node = node.files?.[segment]
      if (node === undefined) throw new Error(`missing ${path} in ${asar}`)
    }
    const buffer = Buffer.alloc(node.size)
    readSync(fd, buffer, 0, node.size, 8 + headerSize + Number(node.offset))
    return buffer.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/**
 * Load the SDK's manifest parser and the host's extension validator.
 *
 * Returns undefined when MiniMax Code is not installed.
 */
export async function loadSdk() {
  const asar = asarPath()
  if (asar === undefined) return undefined
  const packageDir = join(CACHE_DIR, 'node_modules', '@minimax', 'model-access-sdk')
  const distDir = join(packageDir, 'dist')
  mkdirSync(distDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
    name: '@minimax/model-access-sdk',
    version: '2.0.0',
    type: 'module',
    main: './dist/index.js',
    exports: { '.': './dist/index.js' },
  }, null, 2))
  writeFileSync(join(distDir, 'manifest.js'), readAsarFile(asar, '/node_modules/@minimax/model-access-sdk/dist/manifest.js'))
  writeFileSync(join(distDir, 'contracts.js'), 'export {}\n')
  writeFileSync(join(distDir, 'index.js'), "export * from './manifest.js'\n")
  writeFileSync(join(distDir, 'extension-validation.js'), readAsarFile(
    asar,
    '/node_modules/@mavis/local-runtime-v2/dist/service/model-access-extension/core/extension-validation.js',
  ))
  const manifest = await import(pathToFileURL(join(distDir, 'manifest.js')).href)
  const validation = await import(pathToFileURL(join(distDir, 'extension-validation.js')).href)
  return { manifest, validation }
}
