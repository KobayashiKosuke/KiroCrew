/**
 * The cards the remote-crew viewport shows about a pane it cannot load as-is:
 * the "open the dashboard on localhost" card for a non-loopback origin with no
 * relay, and the reconnect card for a relayed pane whose capability reached its
 * one-hour hard deadline. Split out of InstancesViewport to keep it under the
 * file-size cap.
 */
import type { CSSProperties, ReactNode } from 'react'
import { AlertTriangle } from 'lucide-react'

import { i18nT } from '../i18n/t'
import InstanceTabBar from './InstanceTabBar'
import { Btn } from './ui'

/** Full-pane card: this pane needs a loopback dashboard address. */
export function NonLoopbackCard(
  { name, dragStrip, stripInsetStyle }: { name: string; dragStrip: ReactNode; stripInsetStyle?: CSSProperties },
) {
  return (
    <div className="absolute inset-0 flex flex-col bg-bg">
      {dragStrip}
      {/* Escape hatch, same as the other panels: while a remote tab is active the
          local header is display:none, so this strip is the only way back to
          Local or another instance. */}
      <InstanceTabBar variant="strip" style={stripInsetStyle} />
      <div className="flex-1 flex items-center justify-center p-6">
        <div className="max-w-md w-full flex flex-col items-center gap-3 text-center">
          <AlertTriangle size={28} className="text-[var(--danger)]" />
          <div className="text-sm font-medium text-text">{name}</div>
          <div className="text-xs text-muted">
            {i18nT('components.instancesViewport.pane_needs_loopback_origin')}
          </div>
          <div className="text-xs text-muted">
            {i18nT('components.instancesViewport.pane_needs_loopback_origin_how')}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * A bar along the bottom of a relayed pane whose capability hit its hard
 * deadline. The pane above it is left in place, so any unsent text can still be
 * copied; reconnecting loads a new capability URL, which replaces the document.
 */
export function RelayReconnectBar({ onReconnect }: { onReconnect: () => void }) {
  return (
    <div
      role="status"
      className="absolute left-0 right-0 bottom-0 flex flex-wrap items-center gap-3 border-t border-border bg-bg p-3"
    >
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium text-text">
          {i18nT('components.instancesViewport.relay_pane_expired')}
        </div>
        <div className="text-xs text-muted">
          {i18nT('components.instancesViewport.relay_pane_expired_how')}
        </div>
      </div>
      <Btn primary onClick={onReconnect}>
        {i18nT('components.instancesViewport.relay_pane_reconnect')}
      </Btn>
    </div>
  )
}
