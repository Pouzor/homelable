import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios'
import { handleDocs } from './docs/localApi'
import { handleInventory } from './inventoryApi'

/** What the demo can answer on its own; undefined for everything else. */
function answer(method: string, path: string, params?: Record<string, unknown>, data?: Record<string, unknown>): unknown {
  if (method === 'GET' && path === '/scan/config') return { ranges: ['192.168.1.0/24', '192.168.20.0/24'] }
  return handleInventory(method, path, data) ?? handleDocs(method, path, params, data)
}

/**
 * Axios adapter of the demo build: there is no backend, so no request may leave
 * the browser. The inventory and the documentation are served
 * locally; any other call is rejected,
 * as with an unreachable server.
 */
export async function demoAdapter(config: InternalAxiosRequestConfig): Promise<AxiosResponse> {
  const body: unknown = typeof config.data === 'string' ? JSON.parse(config.data) : undefined
  const data = answer((config.method ?? 'get').toUpperCase(), config.url ?? '', config.params, body as Record<string, unknown> | undefined)
  if (data === undefined) throw new Error('The live demo has no backend')
  return { data, status: 200, statusText: 'OK', headers: {}, config }
}
