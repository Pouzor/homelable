import { useEffect, useRef } from 'react'
import { isTypingTarget } from '@/utils/keyboard'

export interface ShortcutHandlers {
  onSave: () => void
  onUndo: () => void
  onRedo: () => void
  onSearch: () => void
  onShowShortcuts: () => void
}

/**
 * The app-wide shortcuts. Registered once; handlers are read through a ref, so
 * a re-render never re-registers the listener. Copy/paste lives in
 * CanvasContainer, which knows where to place a paste.
 */
export function useKeyboardShortcuts(handlers: ShortcutHandlers): void {
  const ref = useRef(handlers)
  useEffect(() => { ref.current = handlers })

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const ctrl = e.ctrlKey || e.metaKey
      const typing = isTypingTarget(e)
      const key = e.key.toLowerCase()

      if (ctrl && e.key === 's') { e.preventDefault(); ref.current.onSave(); return }
      // Undo belongs to whatever has the caret: the editor and plain fields keep their own.
      if (ctrl && key === 'z') {
        if (typing) return
        e.preventDefault()
        // A shifted `z` arrives as `Z`: Shift+Z is the other redo.
        if (e.shiftKey) ref.current.onRedo()
        else ref.current.onUndo()
        return
      }
      if (ctrl && key === 'y') { if (typing) return; e.preventDefault(); ref.current.onRedo(); return }
      if (ctrl && e.key === 'k') { e.preventDefault(); ref.current.onSearch(); return }
      if (e.key === '?' && !typing) ref.current.onShowShortcuts()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}
