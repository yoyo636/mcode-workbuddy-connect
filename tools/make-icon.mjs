/**
 * Generate the extension icon.
 *
 * A 128×128 PNG written by hand: the package must stay dependency-free, and
 * the icon is a rounded square with a glyph simple enough to rasterize
 * directly.
 *
 * Usage: node tools/make-icon.mjs
 */

import { deflateSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SIZE = 128

/** One PNG chunk with its length and CRC. */
function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

/** The PNG CRC-32. */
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

/** Whether a pixel is inside a rounded square. */
function insideRoundedRect(x, y, left, top, right, bottom, radius) {
  if (x < left || x > right || y < top || y > bottom) return false
  const cx = Math.min(Math.max(x, left + radius), right - radius)
  const cy = Math.min(Math.max(y, top + radius), bottom - radius)
  const dx = x - cx
  const dy = y - cy
  return dx * dx + dy * dy <= radius * radius
}

/** Render the icon into an RGBA raster. */
function render() {
  const pixels = Buffer.alloc(SIZE * SIZE * 4)
  const set = (x, y, r, g, b, a) => {
    const at = (y * SIZE + x) * 4
    pixels[at] = r
    pixels[at + 1] = g
    pixels[at + 2] = b
    pixels[at + 3] = a
  }
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (!insideRoundedRect(x, y, 4, 4, SIZE - 5, SIZE - 5, 26)) continue
      // Vertical gradient from indigo to near-black.
      const t = y / SIZE
      const r = Math.round(79 + (17 - 79) * t)
      const g = Math.round(70 + (24 - 70) * t)
      const b = Math.round(229 + (39 - 229) * t)
      set(x, y, r, g, b, 255)
    }
  }
  // A speech bubble: a rounded rectangle with a tail.
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (insideRoundedRect(x, y, 26, 30, 101, 82, 14)) set(x, y, 255, 255, 255, 255)
    }
  }
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (insideRoundedRect(x, y, 44, 80, 66, 100, 6)) set(x, y, 255, 255, 255, 255)
    }
  }
  // Three dots inside the bubble.
  for (const cx of [46, 62, 78]) {
    for (let y = 0; y < SIZE; y += 1) {
      for (let x = 0; x < SIZE; x += 1) {
        const dx = x - cx
        const dy = y - 56
        if (dx * dx + dy * dy <= 25) set(x, y, 79, 70, 229, 255)
      }
    }
  }
  return pixels
}

/** Encode a raster as PNG. */
function encode(pixels) {
  const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1))
  for (let y = 0; y < SIZE; y += 1) {
    raw[y * (SIZE * 4 + 1)] = 0
    pixels.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(SIZE, 0)
  ihdr.writeUInt32BE(SIZE, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const here = dirname(fileURLToPath(import.meta.url))
const target = join(here, '..', 'extension', 'assets', 'icon.png')
writeFileSync(target, encode(render()))
console.log(`wrote ${target}`)
