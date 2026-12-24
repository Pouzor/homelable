import { useEffect } from 'react'
import { useCanvasStore } from '@/stores/canvasStore'
import { DemoNoticeModal } from './DemoNoticeModal'
import { installLinkGuard } from './linkGuard'
import { useSimulatedStatus } from './useSimulatedStatus'

/**
 * A page opened in a background tab lays out before the browser has measured
 * it, and frames the canvas on one node. Frame it again once it is looked at.
 */
function useFitOnFirstView(): void {
  useEffect(() => {
    if (!document.hidden) return
    const onVisible = () => {
      if (!document.hidden) useCanvasStore.setState({ fitViewPending: true })
    }
    document.addEventListener('visibilitychange', onVisible, { once: true })
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])
}

/** Everything the demo adds around a page, the app or its live view. */
export function DemoLayer() {
  useEffect(() => installLinkGuard(), [])
  useSimulatedStatus()
  useFitOnFirstView()
  return <DemoNoticeModal />
}
