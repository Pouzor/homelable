import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useKeyboardShortcuts, type ShortcutHandlers } from '../useKeyboardShortcuts'

let handlers: ShortcutHandlers

function press(init: KeyboardEventInit, target: EventTarget = window) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

function inInput(): HTMLInputElement {
  const input = document.createElement('input')
  document.body.appendChild(input)
  return input
}

beforeEach(() => {
  document.body.innerHTML = ''
  handlers = {
    onSave: vi.fn(), onUndo: vi.fn(), onRedo: vi.fn(), onSearch: vi.fn(), onShowShortcuts: vi.fn(),
  }
})

describe('useKeyboardShortcuts', () => {
  it('saves on Ctrl+S and Cmd+S, even while typing, and blocks the browser save', () => {
    renderHook(() => useKeyboardShortcuts(handlers))
    expect(press({ key: 's', ctrlKey: true }).defaultPrevented).toBe(true)
    press({ key: 's', metaKey: true }, inInput())
    expect(handlers.onSave).toHaveBeenCalledTimes(2)
  })

  it('undoes on Ctrl+Z and redoes on Ctrl+Shift+Z or Ctrl+Y', () => {
    renderHook(() => useKeyboardShortcuts(handlers))
    press({ key: 'z', ctrlKey: true })
    press({ key: 'Z', ctrlKey: true, shiftKey: true })
    press({ key: 'y', ctrlKey: true })
    expect(handlers.onUndo).toHaveBeenCalledTimes(1)
    expect(handlers.onRedo).toHaveBeenCalledTimes(2)
  })

  it('leaves undo, redo and ? to a focused field', () => {
    renderHook(() => useKeyboardShortcuts(handlers))
    const input = inInput()
    expect(press({ key: 'z', ctrlKey: true }, input).defaultPrevented).toBe(false)
    press({ key: 'y', ctrlKey: true }, input)
    press({ key: '?' }, input)
    expect(handlers.onUndo).not.toHaveBeenCalled()
    expect(handlers.onRedo).not.toHaveBeenCalled()
    expect(handlers.onShowShortcuts).not.toHaveBeenCalled()
  })

  it('opens search on Ctrl+K and the shortcut list on ?', () => {
    renderHook(() => useKeyboardShortcuts(handlers))
    press({ key: 'k', ctrlKey: true })
    press({ key: '?' })
    expect(handlers.onSearch).toHaveBeenCalledOnce()
    expect(handlers.onShowShortcuts).toHaveBeenCalledOnce()
  })

  it('calls the latest handlers after a re-render', () => {
    const { rerender } = renderHook((h: ShortcutHandlers) => useKeyboardShortcuts(h), { initialProps: handlers })
    const next = { ...handlers, onSave: vi.fn() }
    rerender(next)
    press({ key: 's', ctrlKey: true })
    expect(next.onSave).toHaveBeenCalledOnce()
    expect(handlers.onSave).not.toHaveBeenCalled()
  })

  it('stops listening once unmounted', () => {
    const { unmount } = renderHook(() => useKeyboardShortcuts(handlers))
    unmount()
    press({ key: 's', ctrlKey: true })
    expect(handlers.onSave).not.toHaveBeenCalled()
  })
})
