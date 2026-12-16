/**
 * The WorkBuddy proxy, as a standalone process.
 *
 * The proxy used to live inside the plugin's MCP server, which tied it to the
 * host's plugin lifecycle: when the host closed that server, the proxy died
 * with it and the provider stopped resolving. A dedicated process (registered
 * with launchd) survives that, and so does a restart of MiniMax Code.
 *
 * It binds the port the host's configuration already points at, so the
 * configuration never has to change.
 *
 * Usage: node lib/proxy-daemon.mjs [workbuddy|workbuddy-ai]
 */

import { WorkBuddyProxy } from './proxy.mjs'
import { WorkBuddyUpstream } from './upstream.mjs'
import { needsRefresh, payloadAfterRefresh } from './credential.mjs'
import * as store from './store.mjs'

/** How often the credential is checked for expiry. */
const REFRESH_CHECK_MS = 5 * 60 * 1000

const providerId = process.argv[2] ?? 'workbuddy'
const upstream = new WorkBuddyUpstream()
const proxy = new WorkBuddyProxy({ upstream, providerId })

/** Renew the credential before a request needs it. */
async function keepCredentialFresh() {
  const payload = await store.readCredential(providerId)
  if (payload === undefined) return
  if (!needsRefresh(payload)) return
  if (!payload.refreshToken) return
  try {
    const outcome = await upstream.refreshToken(payload)
    await store.writeCredential(providerId, payloadAfterRefresh(payload, outcome))
  } catch {
    // A failed renewal is retried on the next tick; the next request reports
    // the credential error itself.
  }
}

const port = await proxy.start()
process.stdout.write(`workbuddy proxy listening on ${proxy.baseUrl()} (${providerId})\n`)

const timer = setInterval(() => {
  void keepCredentialFresh()
}, REFRESH_CHECK_MS)
timer.unref?.()

/** Stop cleanly: the host's plugin process may signal the group. */
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    void proxy.stop().finally(() => process.exit(0))
  })
}
