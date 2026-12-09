import { describe, it, expect } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useConnectionTest } from '../useConnectionTest'

/** What axios rejects with: its own generic message, the backend's reason in `detail`. */
const apiError = (status: number, detail: string) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data: { detail } },
  })

describe('useConnectionTest', () => {
  it('starts idle with no message', () => {
    const { result } = renderHook(() => useConnectionTest())
    expect(result.current.status).toBe('idle')
    expect(result.current.message).toBe('')
    expect(result.current.testing).toBe(false)
  })

  it('reports testing while the call is in flight', async () => {
    const { result } = renderHook(() => useConnectionTest())
    let resolve!: (v: { connected: boolean; message: string }) => void
    let pending!: Promise<unknown>
    act(() => {
      pending = result.current.run(() => new Promise((r) => { resolve = r }))
    })
    expect(result.current.status).toBe('testing')
    expect(result.current.testing).toBe(true)
    await act(async () => {
      resolve({ connected: true, message: 'ok' })
      await pending
    })
    expect(result.current.testing).toBe(false)
  })

  it('records a successful answer and hands it back with its extra fields', async () => {
    const { result } = renderHook(() => useConnectionTest())
    let answer: unknown
    await act(async () => {
      answer = await result.current.run(async () => ({ connected: true, message: 'Connected', counts: { clients: 3 } }))
    })
    expect(result.current.status).toBe('ok')
    expect(result.current.message).toBe('Connected')
    expect(answer).toEqual({ connected: true, message: 'Connected', counts: { clients: 3 } })
  })

  it('records a refused connection as a failure with its message', async () => {
    const { result } = renderHook(() => useConnectionTest())
    await act(async () => {
      await result.current.run(async () => ({ connected: false, message: 'Connection refused' }))
    })
    expect(result.current.status).toBe('fail')
    expect(result.current.message).toBe('Connection refused')
  })

  it("shows the backend's reason for a thrown call, not axios' status line", async () => {
    const { result } = renderHook(() => useConnectionTest())
    let answer: unknown = 'unset'
    await act(async () => {
      answer = await result.current.run(() => Promise.reject(apiError(400, 'No API key configured')))
    })
    expect(result.current.status).toBe('fail')
    expect(result.current.message).toBe('No API key configured')
    expect(answer).toBeUndefined()
  })

  it('falls back to the given message when the error says nothing', async () => {
    const { result } = renderHook(() => useConnectionTest('Request failed — check broker address'))
    await act(async () => {
      await result.current.run(() => Promise.reject({}))
    })
    expect(result.current.message).toBe('Request failed — check broker address')
  })

  it('reset returns to idle', async () => {
    const { result } = renderHook(() => useConnectionTest())
    await act(async () => {
      await result.current.run(async () => ({ connected: false, message: 'nope' }))
    })
    act(() => result.current.reset())
    expect(result.current.status).toBe('idle')
    expect(result.current.message).toBe('')
  })
})
