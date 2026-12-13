/**
 * A live check against the real WorkBuddy endpoints.
 *
 * It sends the extension's own requests — with no credentials — and reports
 * what the upstream answered. Without a sign-in the upstream must refuse the
 * call; the point of the check is that the request is well-formed enough to
 * reach the API and be judged on its credentials rather than on its shape.
 *
 * Usage: node tools/live-check.mjs
 */

import { WorkBuddyUpstream } from '../model-access-extension/lib/upstream.mjs'
import { REGION_CN, REGION_GLOBAL } from '../model-access-extension/lib/protocol.mjs'

const upstream = new WorkBuddyUpstream()

const anonymous = { accessToken: '', refreshToken: '', uid: '', domain: '', region: REGION_CN }

async function check(label, run) {
  try {
    const outcome = await run()
    console.log(`ok   ${label} — ${outcome}`)
  } catch (error) {
    console.log(`FAIL ${label} — ${String(error?.message ?? error)}`)
    process.exitCode = 1
  }
}

await check('domestic login state', async () => {
  const response = await fetch('https://copilot.tencent.com/v2/plugin/auth/state?platform=CLI', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest',
      Origin: 'https://www.codebuddy.cn',
      Referer: 'https://www.codebuddy.cn/',
      'User-Agent': 'CLI/2.63.2 CodeBuddy/2.63.2',
    },
    body: '{}',
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text()
  return `http ${response.status} ${text.slice(0, 120).replace(/\s+/gu, ' ')}`
})

await check('domestic chat without credentials', async () => {
  const response = await upstream.chatRequest({
    credential: anonymous,
    region: REGION_CN,
    model: { id: 'glm-5.3' },
    input: 'https://copilot.tencent.com/v2/chat/completions',
    init: { body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'ping' }] }) },
  })
  const text = await response.text()
  return `http ${response.status} ${text.slice(0, 120).replace(/\s+/gu, ' ')}`
})

await check('domestic catalog without credentials', async () => {
  const response = await fetch('https://copilot.tencent.com/console/enterprises/personal/models', {
    headers: { Authorization: 'Bearer ', Accept: 'application/json', Origin: 'https://www.codebuddy.cn', Referer: 'https://www.codebuddy.cn/' },
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text()
  return `http ${response.status} ${text.slice(0, 120).replace(/\s+/gu, ' ')}`
})

await check('international console chat without credentials', async () => {
  const response = await upstream.chatRequest({
    credential: { ...anonymous, region: REGION_GLOBAL },
    region: REGION_GLOBAL,
    model: { id: 'glm-5.3' },
    input: 'https://www.workbuddy.ai/console/chat/completions',
    init: { body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'ping' }] }) },
  })
  const text = await response.text()
  return `http ${response.status} ${text.slice(0, 120).replace(/\s+/gu, ' ')}`
})
