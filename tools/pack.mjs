/**
 * Pack the extension folder into a zip.
 *
 * The MiniMax Code host installs an extension from a folder or from a zip;
 * this writes the zip by hand so the repository stays dependency-free.
 *
 * Usage: node tools/pack.mjs [output.zip]
 */

import { deflateRawSync } from 'node:zlib'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * What to pack.
 *
 * `node tools/pack.mjs` packs both packages: the model access extension and
 * the MiniMax Code plugin. `node tools/pack.mjs <dir> <out.zip>` packs one.
 */
/**
 * What to pack.
 *
 * The plugin package is the repository root, so its zip takes only the files
 * the plugin itself declares; the model access extension is a directory of
 * its own.
 */
const PLUGIN_FILES = [
  'README.md',
  '.minimax-plugin/plugin.json',
  'hooks/hooks.json',
  'hooks/register.tsx',
  'hooks/state.ts',
  'icon.png',
  'workbuddy-server.mjs',
  'workbuddy.mcp.json',
  ...readdirSync(join(here, '..', 'lib')).filter(name => name.endsWith('.mjs')).map(name => `lib/${name}`),
]

const packages = [
  { dir: 'model-access-extension', out: 'mcode-workbuddy-connect.zip', include: undefined },
  { dir: '.', out: 'mcode-workbuddy-connect-plugin.zip', include: PLUGIN_FILES },
]

const chosen = process.argv[2] === undefined
  ? packages
  : [{ dir: process.argv[2], out: process.argv[3] ?? `${process.argv[2]}.zip`, include: undefined }]

/** Every file under a directory, relative to it. */
function walk(root, dir = root) {
  const files = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) files.push(...walk(root, full))
    else files.push(relative(root, full))
  }
  return files.sort()
}

/** The CRC-32 of a buffer. */
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** The DOS time and date of a timestamp. */
function dosTime(date) {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() / 2) & 0x1f)
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f)
  return { time, day }
}

/** Write one zip of one directory. */
function pack(packageDir, target, include) {
const now = new Date()
const { time, day } = dosTime(now)
const locals = []
const centrals = []
let offset = 0

for (const name of include === undefined ? walk(packageDir) : include) {
  const content = readFileSync(join(packageDir, name))
  const compressed = deflateRawSync(content, { level: 9 })
  const crc = crc32(content)
  const nameBytes = Buffer.from(name.split(sep).join('/'), 'utf8')

  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0, 6)
  local.writeUInt16LE(8, 8)
  local.writeUInt16LE(time, 10)
  local.writeUInt16LE(day, 12)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(content.length, 22)
  local.writeUInt16LE(nameBytes.length, 26)
  local.writeUInt16LE(0, 28)
  locals.push(local, nameBytes, compressed)

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0, 8)
  central.writeUInt16LE(8, 10)
  central.writeUInt16LE(time, 12)
  central.writeUInt16LE(day, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(compressed.length, 20)
  central.writeUInt32LE(content.length, 24)
  central.writeUInt16LE(nameBytes.length, 28)
  central.writeUInt16LE(0, 30)
  central.writeUInt16LE(0, 32)
  central.writeUInt16LE(0, 34)
  central.writeUInt16LE(0, 36)
  central.writeUInt32LE(0, 38)
  central.writeUInt32LE(offset, 42)
  centrals.push(central, nameBytes)

  offset += local.length + nameBytes.length + compressed.length
}

const centralBuffer = Buffer.concat(centrals)
const end = Buffer.alloc(22)
end.writeUInt32LE(0x06054b50, 0)
end.writeUInt16LE(0, 4)
end.writeUInt16LE(0, 6)
end.writeUInt16LE(centrals.length / 2, 8)
end.writeUInt16LE(centrals.length / 2, 10)
end.writeUInt32LE(centralBuffer.length, 12)
end.writeUInt32LE(offset, 16)
end.writeUInt16LE(0, 20)

writeFileSync(target, Buffer.concat([...locals, centralBuffer, end]))
console.log(`wrote ${target}`)
}

for (const item of chosen) {
  pack(join(here, '..', item.dir), join(here, '..', item.out), item.include)
}
