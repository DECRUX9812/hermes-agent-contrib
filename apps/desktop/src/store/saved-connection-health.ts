/**
 * Per–saved-connection health state, derived from the gateway registry's scope
 * entries — not a parallel tracking system. The connection switcher and settings
 * rows subscribe to `$secondaryHealthEpoch` and re-derive on each bump.
 *
 * States:
 *  - connected:    socket is open
 *  - connecting:   first dial in progress, no failures yet
 *  - retrying:     subsequent dial attempts, still within the 60 s budget
 *  - exhausted:    failing for longer than RELAY_EXHAUST_MS, or parked (wantOpen false)
 *  - needs-sign-in: the relay refused with a credential / sign-in error
 *  - null:         no secondary opened for this connection (unknown)
 */
import { registryBackendScopeKey } from '@hermes/shared'
import { atom } from 'nanostores'

import { gatewayState } from './gateway-registry-state'

export type SavedConnectionHealth = 'connected' | 'connecting' | 'exhausted' | 'needs-sign-in' | 'retrying'

/**
 * After this many ms of continuous dial failures (measured from dialFailures.since),
 * the UI shows the connection as exhausted. Matches the webapp boot retry budget.
 */
export const RELAY_EXHAUST_MS = 60_000

/**
 * Bump counter. Incrementing forces every `useConnectionHealth()` subscriber to
 * re-derive. Bumped from gateway.ts on: dial failure, reconnect schedule, state
 * change (open/close), reauth failure, park.
 */
export const $secondaryHealthEpoch = atom(0)

export function bumpSecondaryHealth(): void {
  $secondaryHealthEpoch.set($secondaryHealthEpoch.get() + 1)
}

/**
 * Derive the health of a saved connection from the gateway registry's existing
 * scope entries: `secondaries`, `dialFailures`, `reauthFailures`.
 *
 * @param connectionId - The registry connection id (e.g. `100-84-81-81-9119`)
 * @param profile      - Profile name on that connection (default: `'default'`)
 */
export function connectionHealth(connectionId: string, profile = 'default'): SavedConnectionHealth | null {
  const g = gatewayState()
  const scope = registryBackendScopeKey(connectionId, profile)
  const entry = g.secondaries.get(scope)
  const dialFailure = g.dialFailures.get(scope)
  const reauthFailure = g.reauthFailures.get(scope)

  // Reauth failure → needs sign-in (highest priority: nothing else can help)
  if (reauthFailure) {
    return 'needs-sign-in'
  }

  // Socket open → connected
  if (entry?.gateway?.connectionState === 'open') {
    return 'connected'
  }

  // Parked (wantOpen=false) → exhausted (gave up)
  if (entry && !entry.wantOpen) {
    return 'exhausted'
  }

  // Dial failure elapsed budget: if failing for longer than RELAY_EXHAUST_MS, exhausted
  if (dialFailure && dialFailure.streak > 0) {
    const elapsed = Date.now() - dialFailure.since

    if (elapsed >= RELAY_EXHAUST_MS) {
      return 'exhausted'
    }

    return 'retrying'
  }

  // Entry exists, wants to be open, no failures yet → connecting
  if (entry?.wantOpen) {
    return 'connecting'
  }

  // No secondary opened for this connection
  return null
}
