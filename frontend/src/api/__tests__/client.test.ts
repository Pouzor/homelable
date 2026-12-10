import { describe, it, expect, vi, beforeEach } from 'vitest'

type Interceptor<T> = {
  fulfilled?: (v: T) => T | Promise<T>
  rejected?: (e: unknown) => unknown
}

interface MockInstance {
  defaults: { baseURL?: string; withCredentials?: boolean }
  interceptors: {
    request: { use: (f: Interceptor<unknown>['fulfilled'], r?: Interceptor<unknown>['rejected']) => void }
    response: { use: (f: Interceptor<unknown>['fulfilled'], r?: Interceptor<unknown>['rejected']) => void }
  }
  get: ReturnType<typeof vi.fn>
  post: ReturnType<typeof vi.fn>
  patch: ReturnType<typeof vi.fn>
  delete: ReturnType<typeof vi.fn>
  __req: Interceptor<{ headers: Record<string, string> }>
  __res: Interceptor<unknown>
}

const hoisted = vi.hoisted(() => ({ instances: [] as unknown[] }))
const instances = hoisted.instances as MockInstance[]

vi.mock('axios', () => {
  return {
    default: {
      create: (cfg: { baseURL?: string; withCredentials?: boolean }) => {
        const inst: MockInstance = {
          defaults: { baseURL: cfg?.baseURL, withCredentials: cfg?.withCredentials },
          interceptors: {
            request: { use: (f: unknown, r?: unknown) => { inst.__req = { fulfilled: f as never, rejected: r as never } } },
            response: { use: (f: unknown, r?: unknown) => { inst.__res = { fulfilled: f as never, rejected: r as never } } },
          },
          get: vi.fn(() => Promise.resolve({ data: {} })),
          post: vi.fn(() => Promise.resolve({ data: {} })),
          patch: vi.fn(() => Promise.resolve({ data: {} })),
          delete: vi.fn(() => Promise.resolve({ data: {} })),
          __req: {},
          __res: {},
        }
        hoisted.instances.push(inst)
        return inst
      },
    },
  }
})

import { useAuthStore } from '@/stores/authStore'
import * as clientModule from '../client'

describe('api/client', () => {
  const mod = clientModule
  const [api, publicApi] = instances

  beforeEach(() => {
    useAuthStore.setState({ token: null, csrfToken: null, isAuthenticated: false })
    api.get.mockClear()
    api.post.mockClear()
    api.patch.mockClear()
    api.delete.mockClear()
    publicApi.get.mockClear()
    publicApi.post.mockClear()
  })

  it('creates two axios instances with /api/v1 baseURL', () => {
    expect(instances).toHaveLength(2)
    expect(api.defaults.baseURL).toBe('/api/v1')
    expect(api.defaults.withCredentials).toBe(true)
    expect(publicApi.defaults.baseURL).toBe('/api/v1')
  })

  it('mounts both instances under a configured base path', async () => {
    const before = instances.length
    vi.stubEnv('BASE_URL', '/homelab/')
    vi.resetModules()
    await import('../client')
    const [subApi, subPublicApi] = instances.slice(before)
    expect(subApi.defaults.baseURL).toBe('/homelab/api/v1')
    expect(subApi.defaults.withCredentials).toBe(true)
    expect(subPublicApi.defaults.baseURL).toBe('/homelab/api/v1')
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('exports `api` matching the first created instance', () => {
    expect(mod.api).toBe(api)
  })

  it('request interceptor adds Authorization header when token present', () => {
    useAuthStore.setState({ token: 'tok-123', isAuthenticated: true })
    const cfg = { headers: {} as Record<string, string> }
    const out = api.__req.fulfilled!(cfg)
    expect((out as typeof cfg).headers.Authorization).toBe('Bearer tok-123')
  })

  it('request interceptor leaves headers untouched when no token', () => {
    const cfg = { headers: {} as Record<string, string> }
    const out = api.__req.fulfilled!(cfg)
    expect((out as typeof cfg).headers.Authorization).toBeUndefined()
  })

  it('adds the in-memory OIDC CSRF token only to unsafe requests', () => {
    useAuthStore.setState({ csrfToken: 'csrf-123' })
    const post = { method: 'post', headers: {} as Record<string, string> }
    const get = { method: 'get', headers: {} as Record<string, string> }

    api.__req.fulfilled!(post)
    api.__req.fulfilled!(get)

    expect(post.headers['X-Homelable-CSRF']).toBe('csrf-123')
    expect(get.headers['X-Homelable-CSRF']).toBeUndefined()
  })

  it('response interceptor passes through 2xx responses', () => {
    const r = { status: 200, data: { ok: true } }
    expect(api.__res.fulfilled!(r)).toBe(r)
  })

  it('response interceptor calls logout on 401', async () => {
    const logout = vi.spyOn(useAuthStore.getState(), 'logout')
    useAuthStore.setState({ token: 't', isAuthenticated: true, logout })
    const err = { response: { status: 401 } }
    await expect(api.__res.rejected!(err)).rejects.toBe(err)
    expect(logout).toHaveBeenCalled()
  })

  it('response interceptor does not call logout on non-401', async () => {
    const logout = vi.fn()
    useAuthStore.setState({ token: 't', isAuthenticated: true, logout })
    const err = { response: { status: 500 } }
    await expect(api.__res.rejected!(err)).rejects.toBe(err)
    expect(logout).not.toHaveBeenCalled()
  })

  it('response interceptor handles error with no response object', async () => {
    const logout = vi.fn()
    useAuthStore.setState({ logout })
    const err = { message: 'network down' }
    await expect(api.__res.rejected!(err)).rejects.toBe(err)
    expect(logout).not.toHaveBeenCalled()
  })

  it('publicApi has no request/response interceptors registered', () => {
    expect(publicApi.__req.fulfilled).toBeUndefined()
    expect(publicApi.__res.fulfilled).toBeUndefined()
  })

  it('authApi.login posts to /auth/login', () => {
    mod.authApi.login('u', 'p')
    expect(api.post).toHaveBeenCalledWith('/auth/login', { username: 'u', password: 'p' })
  })

  it('authApi discovers auth publicly and manages the current session', () => {
    mod.authApi.config()
    expect(publicApi.get).toHaveBeenCalledWith('/auth/config')
    mod.authApi.me()
    expect(api.get).toHaveBeenCalledWith('/auth/me')
    mod.authApi.logout()
    expect(api.post).toHaveBeenCalledWith('/auth/logout')
  })

  it('canvasApi.load GETs /canvas', () => {
    mod.canvasApi.load()
    expect(api.get).toHaveBeenCalledWith('/canvas', expect.objectContaining({}))
  })

  it('canvasApi.save POSTs to /canvas/save with payload', () => {
    const payload = { nodes: [], edges: [], viewport: {} }
    mod.canvasApi.save(payload)
    expect(api.post).toHaveBeenCalledWith('/canvas/save', payload)
  })

  it('nodesApi CRUD calls correct endpoints', () => {
    mod.nodesApi.create({ a: 1 })
    expect(api.post).toHaveBeenCalledWith('/nodes', { a: 1 })
    mod.nodesApi.update('n1', { b: 2 })
    expect(api.patch).toHaveBeenCalledWith('/nodes/n1', { b: 2 })
    mod.nodesApi.delete('n1')
    expect(api.delete).toHaveBeenCalledWith('/nodes/n1')
  })

  it('edgesApi CRUD calls correct endpoints', () => {
    mod.edgesApi.create({ s: 'a', t: 'b' })
    expect(api.post).toHaveBeenCalledWith('/edges', { s: 'a', t: 'b' })
    mod.edgesApi.delete('e1')
    expect(api.delete).toHaveBeenCalledWith('/edges/e1')
  })

  it('liveviewApi.load uses publicApi with key param', () => {
    mod.liveviewApi.load('k-1')
    expect(publicApi.get).toHaveBeenCalledWith('/liveview', { params: { key: 'k-1' } })
    expect(api.get).not.toHaveBeenCalled()
  })

  it('liveviewApi.load forwards design as design_id when provided', () => {
    mod.liveviewApi.load('k-1', 'design-9')
    expect(publicApi.get).toHaveBeenCalledWith('/liveview', { params: { key: 'k-1', design_id: 'design-9' } })
  })

  it('liveviewApi.getConfig hits the authenticated config endpoint', () => {
    mod.liveviewApi.getConfig()
    expect(api.get).toHaveBeenCalledWith('/liveview/config')
  })

  it('scanApi endpoints route correctly', () => {
    mod.scanApi.trigger()
    expect(api.post).toHaveBeenCalledWith('/scan/trigger', {})
    mod.scanApi.pending()
    expect(api.get).toHaveBeenCalledWith('/scan/pending')
    mod.scanApi.hidden()
    expect(api.get).toHaveBeenCalledWith('/scan/hidden')
    mod.scanApi.runs()
    expect(api.get).toHaveBeenCalledWith('/scan/runs')
    mod.scanApi.clearPending()
    expect(api.delete).toHaveBeenCalledWith('/scan/pending')
    mod.scanApi.approve('d1', { foo: 'bar' })
    expect(api.post).toHaveBeenCalledWith('/scan/pending/d1/approve', { foo: 'bar' })
    mod.scanApi.hide('d1')
    expect(api.post).toHaveBeenCalledWith('/scan/pending/d1/hide')
    mod.scanApi.ignore('d1')
    expect(api.post).toHaveBeenCalledWith('/scan/pending/d1/ignore')
    mod.scanApi.bulkApprove(['a', 'b'])
    expect(api.post).toHaveBeenCalledWith('/scan/pending/bulk-approve', { device_ids: ['a', 'b'], design_id: undefined })
    mod.scanApi.bulkApprove(['a'], 'design-9')
    expect(api.post).toHaveBeenCalledWith('/scan/pending/bulk-approve', { device_ids: ['a'], design_id: 'design-9' })
    mod.scanApi.bulkHide(['a'])
    expect(api.post).toHaveBeenCalledWith('/scan/pending/bulk-hide', { device_ids: ['a'] })
    mod.scanApi.restore('d1')
    expect(api.post).toHaveBeenCalledWith('/scan/pending/d1/restore')
    mod.scanApi.bulkRestore(['a'])
    expect(api.post).toHaveBeenCalledWith('/scan/pending/bulk-restore', { device_ids: ['a'] })
    mod.scanApi.stop('run-1')
    expect(api.post).toHaveBeenCalledWith('/scan/run-1/stop')
    mod.scanApi.getConfig()
    expect(api.get).toHaveBeenCalledWith('/scan/config')
    mod.scanApi.saveConfig({ ranges: ['1.0/24'] })
    expect(api.post).toHaveBeenCalledWith('/scan/config', { ranges: ['1.0/24'] })
  })

  it('settingsApi get/save', () => {
    mod.settingsApi.get()
    expect(api.get).toHaveBeenCalledWith('/settings')
    mod.settingsApi.save({ interval_seconds: 30, service_check_enabled: true, service_check_interval: 600 })
    expect(api.post).toHaveBeenCalledWith('/settings', { interval_seconds: 30, service_check_enabled: true, service_check_interval: 600 })
  })

  it('zigbeeApi.testConnection/importNetwork/importToPending', () => {
    const cfg = { mqtt_host: 'h', mqtt_port: 1883 }
    mod.zigbeeApi.testConnection(cfg)
    expect(api.post).toHaveBeenCalledWith('/zigbee/test-connection', cfg)
    mod.zigbeeApi.importNetwork(cfg)
    expect(api.post).toHaveBeenCalledWith('/zigbee/import', cfg)
    mod.zigbeeApi.importToPending(cfg)
    expect(api.post).toHaveBeenCalledWith('/zigbee/import-pending', cfg)
  })

  it('zigbeeApi.getImportJob polls the job by id', () => {
    mod.zigbeeApi.getImportJob('job-1')
    expect(api.get).toHaveBeenCalledWith('/zigbee/import/job-1')
  })

  it('zwaveApi.testConnection/importNetwork/importToPending', () => {
    const cfg = { mqtt_host: 'h', mqtt_port: 1883, prefix: 'zwave', gateway_name: 'zwavejs2mqtt' }
    mod.zwaveApi.testConnection(cfg)
    expect(api.post).toHaveBeenCalledWith('/zwave/test-connection', cfg)
    mod.zwaveApi.importNetwork(cfg)
    expect(api.post).toHaveBeenCalledWith('/zwave/import', cfg)
    mod.zwaveApi.importToPending(cfg)
    expect(api.post).toHaveBeenCalledWith('/zwave/import-pending', cfg)
  })

  it('proxmoxApi.testConnection/importNetwork/importToPending', () => {
    const cfg = { host: 'pve', port: 8006, token_id: 'u@pam!t', token_secret: 's', verify_tls: true }
    mod.proxmoxApi.testConnection(cfg)
    expect(api.post).toHaveBeenCalledWith('/proxmox/test-connection', cfg)
    mod.proxmoxApi.importNetwork(cfg)
    expect(api.post).toHaveBeenCalledWith('/proxmox/import', cfg)
    mod.proxmoxApi.importToPending(cfg)
    expect(api.post).toHaveBeenCalledWith('/proxmox/import-pending', cfg)
  })

  it('proxmoxApi.getConfig/saveConfig hit /proxmox/config', () => {
    mod.proxmoxApi.getConfig()
    expect(api.get).toHaveBeenCalledWith('/proxmox/config')
    const conf = { sync_enabled: false, sync_interval: 3600 }
    mod.proxmoxApi.saveConfig(conf)
    expect(api.post).toHaveBeenCalledWith('/proxmox/config', conf)
  })


  it.each([
    'proxmox', 'unraid', 'zigbee', 'zwave', 'unifi', 'omada', 'tailscale',
  ] as const)('%sApi serves the shared importer endpoints under its own prefix', (key) => {
    const importer = (mod as unknown as Record<string, ReturnType<typeof mod.importerApi>>)[`${key}Api`]
    const body = { any: 'body' }
    importer.testConnection(body)
    expect(api.post).toHaveBeenCalledWith(`/${key}/test-connection`, body)
    importer.importToPending(body)
    expect(api.post).toHaveBeenCalledWith(`/${key}/import-pending`, body)
    importer.getConfig()
    expect(api.get).toHaveBeenCalledWith(`/${key}/config`)
    const conf = { sync_enabled: true, sync_interval: 900 }
    importer.saveConfig(conf)
    expect(api.post).toHaveBeenCalledWith(`/${key}/config`, conf)
    importer.syncNow()
    expect(api.post).toHaveBeenCalledWith(`/${key}/sync-now`)
  })

  it('importerApi builds the endpoints for the key it is given', () => {
    const custom = mod.importerApi<{
      connection: { host: string }
      test: { connected: boolean; message: string }
      config: object
      save: object
      imported: unknown
      synced: unknown
    }>('unraid')
    custom.syncNow()
    expect(api.post).toHaveBeenCalledWith('/unraid/sync-now')
    expect(Object.keys(custom).sort()).toEqual(
      ['getConfig', 'importToPending', 'saveConfig', 'syncNow', 'testConnection'],
    )
  })

  it('keeps the extra endpoints beside the shared ones', () => {
    mod.zigbeeApi.getImportJob('j1')
    expect(api.get).toHaveBeenCalledWith('/zigbee/import/j1')
    mod.unraidApi.importNetwork({ host: 'tower' })
    expect(api.post).toHaveBeenCalledWith('/unraid/import', { host: 'tower' })
  })
})
