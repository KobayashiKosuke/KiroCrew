/**
 * Mint and renew a pane-relay capability for each warm crew (RFC
 * rfc-remote-crew-pane-relay), extracted from InstancesViewport so the viewport
 * stays under the file-size cap. The capability goes into `warm[id]` so the
 * viewport's `srcFor` switches the pane onto the relay URL and the iframe mounts.
 *
 * Three things this gets right, each a review finding:
 *
 *  1. Per-attempt independence. A single shared cancel flag used to abort an
 *     in-flight mint for an UNRELATED pane on every `warm` change, stranding it.
 *     Each mint now guards itself with a per-id in-flight set and commits only if
 *     the warm entry it was minted for is still the same generation (same port).
 *  2. Generation binding. A capability is bound to one forward generation; the
 *     gateway rebuilds the forward on a NEW port, invalidating the old
 *     capability. The port it was minted against is recorded, and a re-mint fires
 *     when the warm port no longer matches, so a rebuilt forward never leaves a
 *     dead capability (which the relay 404s and the pane never recovers from).
 *  3. Renewal. The capability is short-lived; a long-lived visible pane would
 *     outlive it and 404 on its next request or a remount. It is renewed a minute
 *     before the recorded deadline (a tick drives the re-check), so the
 *     capability is replaced under the pane before it dies.
 *
 * A refusal (relay off, forward down) leaves no capability, so the pane stays
 * unmounted and the viewport's card explains; the attempt is not retried in a
 * tight loop because an in-flight id is skipped and a committed one is only
 * re-minted on staleness or near-expiry, never every render.
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'

import { api } from '../api/client'
import type { InstanceView } from '../api/client/instances'
import { readPaneSlot } from '../lib/paneLastSlot'
import { setWarm, type WarmConn } from '../store/instancesSlice'
import type { AppDispatch } from '../store'

// A pane-relay capability is short-lived (minted with `expires_in_secs`). Renew it
// this many ms BEFORE its deadline so a long-lived, visible pane never issues a
// request on a dead capability (which the relay 404s). Also the cadence at which
// the mint effect re-checks every warm pane's capability freshness.
const RELAY_CAP_RENEW_LEAD_MS = 60_000
const RELAY_CAP_RENEW_TICK_MS = 30_000

/**
 * Drive the mint/renewal effect. Takes the viewport's own warm map, a ref to it
 * (so a mid-flight commit reads the latest generation), the relay-available gate,
 * and the store dispatch. Owns its in-flight set and renewal tick internally.
 */
export interface PaneRelayHandles {
  /** Whether the pane with this id loads through the relay (hub origin, opaque
   *  sandbox) rather than its loopback forward port. Reads the refs, so the
   *  long-lived message listener is never pinned to a stale snapshot. */
  isRelayPaneId: (id: string) => boolean
  /** The targetOrigin a DOWNWARD post (parent -> pane) must use. A DIRECT pane is
   *  posted to at its exact loopback port -- never a wildcard, so a message cannot
   *  leak to an unintended same-origin frame. A RELAY pane is an OPAQUE-origin
   *  sandbox (CSP `sandbox` with no `allow-same-origin`), which has no tuple origin
   *  to target: the only valid targetOrigin is '*'. That is safe because every
   *  downward post is sent to ONE specific iframe's contentWindow (resolved by
   *  source identity), so '*' reaches only that frame, not a broadcast -- exactly
   *  the case the postMessage spec means '*' for. */
  paneTargetOrigin: (id: string, port: number) => string
  /** Where a REPLY to a message from pane `id` goes. A direct pane is answered at
   *  the exact origin its message came from (`eventOrigin`, already validated as
   *  that pane's loopback origin), so a pane reached as `127.0.0.1` under a
   *  `localhost` page still hears back. A relay pane is an opaque origin whose
   *  events say "null", which is no valid targetOrigin (a reply to it throws and is
   *  lost), so it is answered with '*' -- sent to that one frame only. */
  replyOrigin: (id: string, eventOrigin: string) => string
  /** Start a pane over after its capability hit the one-hour hard deadline. The
   *  replacement capability is a new URL, so loading it replaces the document;
   *  the pane waits for this (the reconnect card) instead of navigating on its
   *  own, so unsent text is never thrown away unasked. */
  reconnectRelayPane: (id: string) => void
}

/** The forward generation (`connected_at`) the instance list reports for each
 *  crew. A same-port rebuild keeps `local_port` and changes this, and every
 *  capability minted against the old generation stops validating. */
function generationsOf(instances: InstanceView[] | undefined): Map<string, number> {
  const out = new Map<string, number>()
  for (const inst of instances ?? []) {
    const gen = inst.status?.connected_at
    if (typeof gen === 'number') out.set(inst.id, gen)
  }
  return out
}

export function usePaneRelayCapability(
  warm: Record<string, WarmConn>,
  warmRef: MutableRefObject<Record<string, WarmConn>>,
  paneRelayAvailable: boolean,
  dispatch: AppDispatch,
  instances?: InstanceView[],
): PaneRelayHandles {
  const mintInFlightRef = useRef<Set<string>>(new Set())
  const generations = generationsOf(instances)
  const generationsRef = useRef(generations)
  generationsRef.current = generations
  // A string key so the effect re-runs when a generation changes, not on every poll.
  const generationKey = [...generations].map(([id, gen]) => id + '=' + gen).join(',')
  const [relayRenewTick, setRelayRenewTick] = useState(0)
  // `paneRelayAvailable` mirrored into a ref so the returned handles (read by the
  // viewport's long-lived message listener) see the current value without the
  // listener being torn down and re-added on each change.
  const availableRef = useRef(paneRelayAvailable)
  availableRef.current = paneRelayAvailable
  const isRelayPaneId = useCallback(
    (id: string): boolean => availableRef.current && !!warmRef.current[id]?.relayCapability,
    [warmRef],
  )
  const paneTargetOrigin = useCallback(
    (id: string, port: number): string =>
      isRelayPaneId(id) ? '*' : `${window.location.protocol}//${window.location.hostname}:${port}`,
    [isRelayPaneId],
  )
  const replyOrigin = useCallback(
    (id: string, eventOrigin: string): string => (isRelayPaneId(id) ? '*' : eventOrigin),
    [isRelayPaneId],
  )

  // A periodic tick re-runs the mint effect so a capability nearing expiry is
  // renewed even when nothing else about `warm` changes.
  useEffect(() => {
    if (!paneRelayAvailable) return
    const t = window.setInterval(() => setRelayRenewTick(n => n + 1), RELAY_CAP_RENEW_TICK_MS)
    return () => window.clearInterval(t)
  }, [paneRelayAvailable])

  useEffect(() => {
    if (!paneRelayAvailable) {
      mintInFlightRef.current.clear()
      return
    }
    const now = Date.now()
    for (const id of Object.keys(warm)) {
      const w = warm[id]
      if (!w) continue
      const liveGen = generationsRef.current.get(id)
      // A capability is for THIS forward only when the port AND the generation
      // still match: a same-port rebuild keeps the port and changes the
      // generation. An unknown generation (not reported yet) defers to the port.
      const genMatches = liveGen === undefined || w.relayCapabilityGeneration === undefined
        || w.relayCapabilityGeneration === liveGen
      const sameGeneration = !!w.relayCapability && w.relayCapabilityPort === w.port && genMatches
      const softAt = w.relayCapabilityExpiresAt ?? 0
      const hardAt = w.relayCapabilityHardExpiresAt ?? softAt
      // Fresh: a capability for THIS generation whose soft deadline is comfortably
      // ahead. Leave it alone.
      const softFresh = sameGeneration && softAt - now > RELAY_CAP_RENEW_LEAD_MS
      // Pinned at the hard deadline: renewal clamps the soft window to the hard
      // deadline, so inside the last lead of the hour a renewal can only return the
      // same few seconds again. Renewing here would re-fire on every state change
      // (a loop that floods the gateway), so wait for the hard deadline itself and
      // let the one hand-off below mint the replacement.
      const pinnedAtHard = sameGeneration && hardAt - now > 0 && hardAt - softAt < RELAY_CAP_RENEW_LEAD_MS
      if (softFresh || pinnedAtHard || mintInFlightRef.current.has(id)) continue
      // Past the hard deadline the only continuation is a NEW capability, which is
      // a new URL: loading it replaces the document and any unsent draft in it.
      // So the pane waits for the person (the reconnect card) instead.
      if (sameGeneration && hardAt - now <= 0) {
        if (!w.relayReconnectNeeded) dispatch(setWarm({ id, conn: { ...w, relayReconnectNeeded: true } }))
        continue
      }
      mintInFlightRef.current.add(id)
      const mintedForPort = w.port
      const slot = readPaneSlot(id) || undefined
      // RENEW an existing capability for the same generation IN PLACE: the server
      // extends its soft expiry and returns the SAME secret (it keeps the original
      // one-hour hard deadline), so the loaded pane's URL stays valid and the iframe
      // is not navigated. Otherwise MINT a fresh one (first open, a rebuilt forward
      // on a new port, or past the hard deadline, which starts a new hour and a new
      // URL -- the one legitimate navigation). A refused renewal falls back to a
      // mint, which the server allows only while the forward is up.
      const canRenew = sameGeneration && hardAt - now > 0
      const request = canRenew
        ? api
            .renewPaneRelayCapability(id, w.relayCapability as string)
            .catch(() => api.mintPaneRelayCapability(id, slot))
        : api.mintPaneRelayCapability(id, slot)
      void request.then(
        res => {
          mintInFlightRef.current.delete(id)
          if (!res?.capability) return
          const cur = warmRef.current[id]
          // Commit only if the pane is still the SAME generation this request
          // targeted. A forward rebuilt mid-flight (new port) makes this
          // capability stale before it lands; dropping it lets the next pass mint
          // against the new generation rather than writing a dead capability.
          if (!cur || cur.port !== mintedForPort) return
          // Same for a same-port rebuild that landed mid-flight: a capability
          // bound to another generation than the one now reported is dead.
          const nowGen = generationsRef.current.get(id)
          if (nowGen !== undefined && res.forward_generation !== undefined && res.forward_generation !== nowGen) return
          dispatch(
            setWarm({
              id,
              conn: {
                ...cur,
                // Unchanged after an in-place renewal, so srcFor's load key (which
                // includes it) is stable and the iframe is NOT navigated.
                relayCapability: res.capability,
                relayCapabilityPort: mintedForPort,
                relayCapabilityGeneration: res.forward_generation,
                relayReconnectNeeded: false,
                relayCapabilityExpiresAt: Date.now() + res.expires_in_secs * 1000,
                relayCapabilityHardExpiresAt: Date.now() + res.hard_expires_in_secs * 1000,
              },
            }),
          )
        },
        () => {
          // Relay off or forward down: no capability, pane stays unmounted. Clear
          // the in-flight mark so a later tick (or reconnect) can try again.
          mintInFlightRef.current.delete(id)
        },
      )
    }
  }, [paneRelayAvailable, warm, relayRenewTick, warmRef, dispatch, generationKey])

  const reconnectRelayPane = useCallback((id: string) => {
    const cur = warmRef.current[id]
    if (!cur) return
    // Clearing the capability lets the next pass mint a fresh one for the pane.
    dispatch(setWarm({
      id,
      conn: {
        ...cur,
        relayCapability: undefined,
        relayCapabilityPort: undefined,
        relayCapabilityGeneration: undefined,
        relayCapabilityExpiresAt: undefined,
        relayCapabilityHardExpiresAt: undefined,
        relayReconnectNeeded: false,
      },
    }))
  }, [warmRef, dispatch])

  return { isRelayPaneId, paneTargetOrigin, replyOrigin, reconnectRelayPane }
}
