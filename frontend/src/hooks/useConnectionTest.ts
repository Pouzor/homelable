import { useCallback, useState } from 'react'
import { apiErrorDetail } from '@/utils/apiError'

export type ConnectionStatus = 'idle' | 'testing' | 'ok' | 'fail'

/** What every importer's `/test-connection` answers. */
export interface ConnectionResult {
  connected: boolean
  message: string
}

export interface ConnectionTest {
  status: ConnectionStatus
  /** The last answer, or the backend's reason for refusing; '' while idle. */
  message: string
  testing: boolean
  /**
   * Runs `test` and records its outcome. Resolves to the answer, or to
   * undefined when the call threw, so a caller can read extra fields (counts).
   */
  run: <R extends ConnectionResult>(test: () => Promise<R>) => Promise<R | undefined>
  reset: () => void
}

/**
 * The Test Connection state of an import modal. A thrown call shows the
 * backend's `detail`, not axios' "Request failed with status code …".
 */
export function useConnectionTest(fallback = 'Connection failed'): ConnectionTest {
  const [status, setStatus] = useState<ConnectionStatus>('idle')
  const [message, setMessage] = useState('')

  const run = useCallback(async <R extends ConnectionResult>(test: () => Promise<R>) => {
    setStatus('testing')
    try {
      const res = await test()
      setStatus(res.connected ? 'ok' : 'fail')
      setMessage(res.message)
      return res
    } catch (e) {
      setStatus('fail')
      setMessage(apiErrorDetail(e, fallback))
      return undefined
    }
  }, [fallback])

  const reset = useCallback(() => {
    setStatus('idle')
    setMessage('')
  }, [])

  return { status, message, testing: status === 'testing', run, reset }
}
