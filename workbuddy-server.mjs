/**
 * The WorkBuddy MCP server of the MiniMax Code plugin.
 *
 * A stdio MCP server with no dependencies: one JSON-RPC message per line on
 * stdin and stdout. The behaviour lives in `lib/tools.mjs`; this file is the
 * transport around it.
 *
 * The daily check-in runs here rather than in a hook: the server lives as long
 * as MiniMax Code does, so the check-in happens whether or not a conversation
 * is open, and a machine that was asleep at the scheduled moment catches up
 * when it is back.
 */

import { createInterface } from 'node:readline'
import { TOOLS, answer, runDueCheckins, startProxies } from './lib/tools.mjs'

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = request
  if (id === undefined) return
  let result
  try {
    result = answer(method, params)
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: String(error?.message ?? error) } })}\n`)
    return
  }
  if (result === undefined) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method ${method}` } })}\n`)
    return
  }
  Promise.resolve(result).then(
    value => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: value })}\n`),
    error => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: String(error?.message ?? error) } })}\n`),
  )
})

// The local proxies come up first: the host reads the provider entries when
// it loads its model table, so they have to be in place before the user picks
// a model.
void startProxies()

// A catch-up on start, then a tick every minute.
setTimeout(() => {
  void runDueCheckins()
}, 5_000).unref?.()
const timer = setInterval(() => {
  void runDueCheckins()
}, 60_000)
timer.unref?.()
