/**
 * Sign in to WorkBuddy from the command line.
 *
 * Talks to the plugin's own MCP server over stdio: it opens a browser
 * authorization attempt, prints the URL, and polls until the human finishes
 * it. The credential lands in the shared state directory, which both the
 * plugin's panel and the model access extension read.
 *
 * Usage: node tools/signin.mjs [workbuddy|workbuddy-ai]
 */

import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const serverPath = join(here, '..', 'workbuddy-server.mjs')

const providerId = process.argv[2] ?? 'workbuddy'

const server = spawn(process.execPath, [serverPath], {
  env: process.env,
  stdio: ['pipe', 'pipe', 'inherit'],
})

/** The JSON-RPC answers, matched to their requests. */
const waiters = new Map()
let buffer = ''
server.stdout.on('data', chunk => {
  buffer += chunk.toString('utf8')
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    const message = JSON.parse(line)
    const waiter = waiters.get(message.id)
    if (waiter !== undefined) {
      waiters.delete(message.id)
      waiter(message)
    }
  }
})

let nextId = 1
function request(method, params) {
  const id = nextId++
  const promise = new Promise(resolve => waiters.set(id, resolve))
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  return promise
}

/** Call one tool and read its answer. */
async function call(tool, args) {
  const message = await request('tools/call', { name: tool, arguments: args })
  const text = message.result?.content?.[0]?.text ?? ''
  let value = text
  try {
    value = JSON.parse(text)
  } catch {
    // A tool that answers in plain text.
  }
  return { isError: message.result?.isError === true, value }
}

const started = await call('signin_start', { providerId })
if (started.isError || !started.value?.authUrl) {
  console.error(`无法开始登录：${started.value?.message ?? '未知错误'}`)
  server.kill()
  process.exit(1)
}

console.log(`请在浏览器里打开下面的地址完成授权（${providerId}）：`)
console.log(started.value.authUrl)
console.log('等待授权中…（每 5 秒轮询一次，最多 30 分钟）')

for (let attempt = 0; attempt < 360; attempt += 1) {
  await new Promise(resolve => setTimeout(resolve, 5000))
  const finished = await call('signin_finish', { providerId, state: started.value.state })
  if (finished.value?.state === 'ok') {
    console.log(`登录成功：${finished.value.nickname || finished.value.uid || providerId}`)
    server.kill()
    process.exit(0)
  }
  if (finished.value?.state === 'pending') continue
  console.error(`登录未完成：${JSON.stringify(finished.value)}`)
  server.kill()
  process.exit(1)
}

console.error('登录超时。')
server.kill()
process.exit(1)
