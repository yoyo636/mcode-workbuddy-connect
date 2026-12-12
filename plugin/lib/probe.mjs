/**
 * The reasoning-effort detection: decide whether a model's `reasoning_effort`
 * parameter is actually validated, and if so which canonical values it
 * accepts.
 *
 * Ported from masknull/dsh-workbuddy-connect (MIT).
 *
 * The order matters and is not an optimization:
 *
 * 1. **Baseline** (no `reasoning_effort`) proves the model, the credential and
 *    the request shape work at all, so a later rejection can be attributed.
 * 2. **Sentinel** (a fresh random, impossible-to-collide value) answers the
 *    one question a per-level sweep cannot: does the upstream validate the
 *    field? A model that accepts the sentinel answers 200 to *everything*, so
 *    its per-level results would be uniformly false positives.
 * 3. **Levels**, only after the sentinel was refused.
 *
 * The result is an observation, never a capability claim. Even a fully
 * successful sweep means "the upstream accepted these spellings", not "these
 * spellings change how the model thinks".
 *
 * A sweep spends a few requests of the account's credit, which is why it
 * never runs without the user's consent.
 */

import { randomBytes } from 'node:crypto'

/** The canonical values a detection tests, in a fixed order. */
export const PROBE_EFFORT_CANDIDATES = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])

/** Prompt body used by every detection request; carries nothing user-specific. */
export const PROBE_PROMPT = 'ping'

/** Output ceiling for a detection request; the answer itself is never read. */
export const PROBE_MAX_TOKENS = 1

/** Per-request ceiling so one hung detection cannot stall the queue. */
export const PROBE_REQUEST_TIMEOUT_MS = 30_000

/**
 * The upstream's "this effort value is not supported" code.
 *
 * Not treated as a permanent protocol promise: anything unrecognized degrades
 * to `unknown` rather than to a capability conclusion.
 */
const INVALID_EFFORT_CODE = 'invalid_reasoning_effort'

/** Default sentinel: unmistakably non-canonical, different on every call. */
export function randomSentinel() {
  return `probe_sentinel_${randomBytes(12).toString('hex')}`
}

/** Whether an attempt is an attributable rejection of the effort value. */
function isEffortRejection(attempt) {
  return attempt.status === 400 && attempt.errorCode === INVALID_EFFORT_CODE
}

/** Whether an attempt shows the upstream accepted the request and streamed. */
function isAcceptance(attempt) {
  return attempt.status === 200 && attempt.streamed
}

/** Why an attempt ended in `unknown`, phrased for a log line. */
function unknownReason(stage, attempt) {
  const code = attempt.errorCode === undefined ? '' : ` (${attempt.errorCode})`
  const detail = attempt.detail === undefined ? '' : `: ${attempt.detail}`
  return `${stage} status ${attempt.status}${code}${detail}`
}

/**
 * Detect one model.
 *
 * `options.candidates` exists so tests can shorten the sweep; production
 * always uses {@link PROBE_EFFORT_CANDIDATES}.
 */
export async function probeModel(options) {
  const sentinel = options.sentinel ?? randomSentinel
  const candidates = options.candidates ?? PROBE_EFFORT_CANDIDATES
  const timeoutMs = options.timeoutMs ?? PROBE_REQUEST_TIMEOUT_MS
  let requests = 0

  const attempt = async (effort) => {
    requests += 1
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await options.send(effort, controller.signal)
    } catch (error) {
      return { status: 0, streamed: false, detail: `transport error: ${String(error)}` }
    } finally {
      clearTimeout(timer)
    }
  }

  // 1. Baseline.
  const baseline = await attempt(undefined)
  if (!isAcceptance(baseline)) {
    return { validation: 'unknown', efforts: [], requests, reason: unknownReason('baseline', baseline) }
  }

  // 2. Sentinel.
  const sentinelAttempt = await attempt(sentinel())
  if (isAcceptance(sentinelAttempt)) {
    // The upstream took a value that cannot exist: stop rather than spend more
    // requests producing false positives.
    return { validation: 'non-validating', efforts: [], requests }
  }
  if (!isEffortRejection(sentinelAttempt)) {
    return { validation: 'unknown', efforts: [], requests, reason: unknownReason('sentinel', sentinelAttempt) }
  }

  // 3. Levels.
  const accepted = []
  for (const effort of candidates) {
    const levelAttempt = await attempt(effort)
    if (isAcceptance(levelAttempt)) {
      accepted.push(effort)
      continue
    }
    if (isEffortRejection(levelAttempt)) continue
    // A non-decisive answer mid-sweep: the partial list is not a finding, so
    // the whole run is reported as unknown rather than under-claiming.
    return { validation: 'unknown', efforts: [], requests, reason: unknownReason(`level ${effort}`, levelAttempt) }
  }

  return { validation: 'validating', efforts: accepted, requests }
}
