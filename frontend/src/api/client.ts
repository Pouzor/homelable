import axios from 'axios'
import { API_BASE_URL } from '@/utils/basePath'
import { useAuthStore } from '@/stores/authStore'
import type { AuthMode, AuthUser } from '@/stores/authStore'
import type { InventoryEntry } from '@/types'
import type { ImporterKey } from '@/utils/importers'
import { DEMO } from '@/demo/mode'
import { demoAdapter } from '@/demo/apiGuard'

// The live demo has no backend: nothing may leave the browser.
const transport = DEMO ? { adapter: demoAdapter } : {}

export const api = axios.create({
  baseURL: API_BASE_URL,
  withCredentials: true,
  ...transport,
})

// Unauthenticated axios instance — no JWT, no 401 redirect (used for public endpoints)
const publicApi = axios.create({ baseURL: API_BASE_URL, ...transport })

api.interceptors.request.use((config) => {
  const { token, csrfToken } = useAuthStore.getState()
  if (token) config.headers.Authorization = `Bearer ${token}`
  const method = config.method?.toUpperCase() ?? 'GET'
  if (csrfToken && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    config.headers['X-Homelable-CSRF'] = csrfToken
  }
  return config
})

api.interceptors.response.use(
  (r) => r,
  (err) => {
    if (err.response?.status === 401) useAuthStore.getState().logout()
    return Promise.reject(err)
  }
)

/** Default or weak credentials the backend still runs with. */
export type SecurityWarning = 'default_admin_password' | 'weak_secret_key' | 'default_mcp_service_key'

export const authApi = {
  config: () => publicApi.get<{ mode: AuthMode; oidc_login_url: string | null }>('/auth/config'),
  login: (username: string, password: string) =>
    api.post<{ access_token: string }>('/auth/login', { username, password }),
  me: () => api.get<AuthUser>('/auth/me'),
  securityWarnings: () => api.get<{ warnings: SecurityWarning[] }>('/auth/security-warnings'),
  logout: () => api.post('/auth/logout'),
}

export const canvasApi = {
  load: (design_id?: string) => {
    const params = design_id ? { design_id } : {}
    return api.get('/canvas', { params })
  },
  save: (payload: {
    nodes: object[]
    edges: object[]
    viewport: object
    custom_style?: object | null
    design_id?: string | null
  }) => api.post('/canvas/save', payload),
}

export const mediaApi = {
  /** Upload an image, returns its server URL (e.g. /api/v1/media/<uuid>.png). */
  upload: async (file: File): Promise<{ url: string; filename: string }> => {
    const form = new FormData()
    form.append('file', file)
    const res = await api.post<{ url: string; filename: string }>('/media/upload', form)
    return res.data
  },
  delete: (filename: string) => api.delete(`/media/${filename}`),
}

/**
 * A canvas node as `GET /nodes` reports it — the fields a reader needs to tell
 * two hosts apart. The canvas itself keeps its own richer React Flow shape; this
 * is only for pickers and lookups.
 */
export interface ApiCanvasNode {
  id: string
  design_id: string | null
  label: string
  type: string
  ip: string | null
  mac: string | null
  hostname: string | null
  os: string | null
  status: string
  check_method: string | null
  last_seen: string | null
}

export const nodesApi = {
  /** Every node, across every design. `label` filters case-insensitively. */
  list: (label?: string) =>
    api.get<ApiCanvasNode[]>('/nodes', { params: label ? { label } : {} }),
  create: (data: object) => api.post('/nodes', data),
  update: (id: string, data: object) => api.patch(`/nodes/${id}`, data),
  delete: (id: string) => api.delete(`/nodes/${id}`),
}

export const edgesApi = {
  create: (data: object) => api.post('/edges', data),
  delete: (id: string) => api.delete(`/edges/${id}`),
}

export const liveviewApi = {
  load: (key: string, design?: string) =>
    publicApi.get('/liveview', { params: { key, ...(design ? { design_id: design } : {}) } }),
  getConfig: () => api.get<{ enabled: boolean; key: string | null }>('/liveview/config'),
}

/**
 * The read-only documentation space at `/documentation?key=…`.
 *
 * On `publicApi`, like live view: no JWT rides along, and a 401 must not bounce
 * a reader towards a login they do not have. Reads only — the public router
 * declares no write for this to call.
 */
export const docsviewApi = {
  tree: (key: string) =>
    publicApi.get<import('@/documentation/types').DocumentSummary[]>('/docsview/tree', {
      params: { key },
    }),
  get: (key: string, id: string) =>
    publicApi.get<import('@/documentation/types').Doc>(`/docsview/${id}`, { params: { key } }),
  revisions: (key: string, id: string) =>
    publicApi.get<import('@/documentation/types').DocRevision[]>(`/docsview/${id}/revisions`, {
      params: { key },
    }),
  revision: (key: string, revisionId: string) =>
    publicApi.get<import('@/documentation/types').DocRevision & { body: string }>(
      `/docsview/revisions/${revisionId}`,
      { params: { key } },
    ),
  getConfig: () => api.get<{ enabled: boolean; key: string | null }>('/docsview/config'),
}

export interface DeepScanConfig {
  http_ranges: string[]
  http_probe_enabled: boolean
  verify_tls: boolean
}

export type ScanConfigData = { ranges: string[] } & DeepScanConfig

/** A row of `scan_runs` — what `/scan/runs` and the device rescan return. */
export interface ScanRunSummary {
  id: string
  // 'failed' is legacy: runs recorded before the backend settled on 'error'
  // for the same condition. Still read, never written.
  status: 'running' | 'done' | 'cancelled' | 'error' | 'failed'
  kind: string
  ranges: string[]
  devices_found: number
  started_at: string
  finished_at: string | null
  error: string | null
}

// A device the backend refused to place because an equivalent node already
// exists on the target design (same ip/mac/ieee). `existing_node_id` points at
// the node already there so the UI can link to it.
export interface SkippedDevice {
  device_id: string
  label: string
  match: 'ip' | 'mac' | 'ieee'
  value: string
  existing_node_id: string | null
}

// 409 body from single approve / create when a same-design duplicate is found.
export interface DuplicateNodeConflict {
  duplicate: true
  existing_node_id: string
  existing_label: string
  match: 'ip' | 'mac' | 'ieee'
  value: string
}

/**
 * The Device Inventory rides the scan routes.
 *
 * `/scan/pending/*` is what the table was called when it was a queue of finds
 * awaiting approval; the rows are the Device Inventory now, but the paths are a
 * published contract the MCP server also calls, so they stay. The method names
 * follow the paths rather than the concept, so a route is easy to find.
 */
export const scanApi = {
  trigger: (deepScan?: Partial<DeepScanConfig>) => api.post('/scan/trigger', deepScan ?? {}),
  pending: () => api.get('/scan/pending'),
  /** Add an inventory entry by hand, for hardware no scan can discover. */
  createPending: (data: {
    hostname: string
    ip?: string | null
    mac?: string | null
    suggested_type?: string | null
    model?: string | null
    vendor?: string | null
    /** "manual" (default) or "rack" for gear created from a rack canvas. */
    discovery_source?: 'manual' | 'rack'
  }) => api.post<{ id: string; hostname: string | null }>('/scan/pending', data),
  /**
   * Edit an inventory row. Partial: only the keys sent are applied, so a caller
   * touching one field never clears the rest. Lifecycle (`status`) and discovery
   * bookkeeping are not editable — approve/hide own those.
   */
  updatePending: (id: string, data: Partial<Omit<InventoryEntry, 'id' | 'status' | 'discovered_at'>>) =>
    api.patch<InventoryEntry>(`/scan/pending/${id}`, data),
  /**
   * Copy an inventory row into a new pending one: specs, properties and front
   * panel carried, addresses and services left behind (issue #481).
   */
  duplicatePending: (id: string) => api.post<InventoryEntry>(`/scan/pending/${id}/duplicate`),
  /**
   * Deep-rescan one known device: every TCP port, then re-fingerprint. Answers
   * "this device predates the scanner knowing that service" (issue #350).
   * Returns the ScanRun, so the caller polls `run` and can `stop` it.
   * 409 when the device has no IP, is hidden, or is already being rescanned.
   */
  rescanDevice: (id: string, opts?: { full_ports?: boolean; ports?: string; http_probe_enabled?: boolean; verify_tls?: boolean }) =>
    api.post<ScanRunSummary>(`/scan/pending/${id}/rescan`, opts ?? {}),
  hidden: () => api.get('/scan/hidden'),
  /**
   * Inventory rows for the guests a Proxmox host runs, resolved from the
   * host→guest links the Proxmox import records. Empty for a non-host device.
   */
  proxmoxChildren: (id: string) =>
    api.get<InventoryEntry[]>(`/scan/pending/${id}/proxmox-children`),
  runs: () => api.get('/scan/runs'),
  run: (runId: string) => api.get<ScanRunSummary>(`/scan/runs/${runId}`),
  clearPending: () => api.delete('/scan/pending'),
  /** Remove one inventory entry. 409 when a rack still mounts it. */
  deletePending: (id: string) => api.delete<{ deleted: boolean }>(`/scan/pending/${id}`),
  approve: (id: string, nodeData: object) =>
    api.post<{
      approved: boolean
      node_id: string
      edges_created: number
      edges: import('@/utils/autoEdges').AutoEdge[]
    }>(`/scan/pending/${id}/approve`, nodeData),
  hide: (id: string) => api.post(`/scan/pending/${id}/hide`),
  ignore: (id: string) => api.post(`/scan/pending/${id}/ignore`),
  bulkApprove: (ids: string[], designId?: string | null) =>
    api.post<{
      approved: number
      node_ids: string[]
      device_ids: string[]
      edges_created: number
      edges: import('@/utils/autoEdges').AutoEdge[]
      skipped: number
      skipped_devices: SkippedDevice[]
    }>('/scan/pending/bulk-approve', { device_ids: ids, design_id: designId ?? undefined }),
  /**
   * Fold several inventory rows into one, keeping `winnerId`. Returns the
   * survivor. The losers' facts, canvas nodes, rack mounts and documents move
   * onto it first — the identity match only runs when a row is created, so two
   * rows for one host never converge on their own.
   */
  merge: (winnerId: string, loserIds: string[]) =>
    api.post<InventoryEntry>('/scan/pending/merge', { winner_id: winnerId, loser_ids: loserIds }),
  bulkHide: (ids: string[]) => api.post<{ hidden: number; skipped: number }>('/scan/pending/bulk-hide', { device_ids: ids }),
  restore: (id: string) => api.post<{ restored: boolean; device_id: string }>(`/scan/pending/${id}/restore`),
  bulkRestore: (ids: string[]) => api.post<{ restored: number; skipped: number }>('/scan/pending/bulk-restore', { device_ids: ids }),
  stop: (runId: string) => api.post(`/scan/${runId}/stop`),
  getConfig: () => api.get<ScanConfigData>('/scan/config'),
  saveConfig: (data: ScanConfigData) => api.post('/scan/config', data),
}

export interface AppSettings {
  interval_seconds: number
  service_check_enabled: boolean
  service_check_interval: number
}

/** What the server returns: the editable settings plus the env-only
 *  STATUS_CHECKER_ENABLED switch (absent on older backends = enabled). */
export interface AppSettingsResponse extends AppSettings {
  status_checker_enabled?: boolean
}

export const settingsApi = {
  get: () => api.get<AppSettingsResponse>('/settings'),
  save: (data: AppSettings) => api.post<AppSettingsResponse>('/settings', data),
}

/** The outcome of the last git sync, kept server-side across restarts. */
export interface GitSyncLast {
  status: 'pushed' | 'unchanged' | 'failed'
  at: string
  commit: string | null
  files_changed: number
  error: string | null
}

/** What GIT_SYNC_* configures. Read-only: the connection is env-only, and the
 *  token never leaves the server. */
export interface GitSyncStatus {
  configured: boolean
  repo_url: string | null
  branch: string | null
  path: string | null
  auth: 'token' | 'ssh' | 'none' | null
  /** GIT_SYNC_MASK_PASSWORDS: URL passwords are masked in what is pushed; absent from older servers. */
  mask_passwords?: boolean
  running: boolean
  last: GitSyncLast | null
}

export interface GitSyncResult {
  status: 'pushed' | 'unchanged'
  commit: string | null
  files_changed: number
  documents: number
  diagrams: number
  synced_at: string
}

/** What a restore can bring back from the git sync repository, one category per kind of data. */
export type RestoreCategory =
  | 'diagrams' | 'racks' | 'styles' | 'documents' | 'history' | 'inventory' | 'media' | 'settings'

/** Where an item exists, compared between the backup and this instance. */
export type RestoreItemStatus = 'git_only' | 'local_only' | 'changed' | 'unchanged'

export type RestoreChoice = 'local' | 'git'

export interface RestoreItem {
  id: string
  label: string
  status: RestoreItemStatus
}

export interface RestorePreview {
  /** The commit compared: the restore refuses to apply once the branch has moved. */
  commit: string
  /** `empty`: nothing on this instance yet. `merge`: the user picks per category. */
  mode: 'empty' | 'merge'
  /** Only the categories the backup holds. */
  categories: Partial<Record<RestoreCategory, { counts: Record<RestoreItemStatus, number>; items: RestoreItem[] }>>
  /** Categories a backup made by an older version does not hold. */
  missing: RestoreCategory[]
  /** What the backup holds only masked, e.g. `url-passwords`. */
  redactions: string[]
  warnings: string[]
}

export interface RestoreRequest {
  commit: string
  decisions: Partial<Record<RestoreCategory, RestoreChoice>>
  overrides: Partial<Record<RestoreCategory, Record<string, RestoreChoice>>>
  prune_local_only: boolean
}

export interface RestoreResult {
  commit: string
  /** The database as it was just before the restore, on the server. */
  backup_path: string
  applied: Partial<Record<RestoreCategory, number>>
  removed: Partial<Record<RestoreCategory, number>>
  skipped: string[]
  /** References cleared because what they pointed at is gone. */
  relinked: number
}

export const gitSyncApi = {
  status: () => api.get<GitSyncStatus>('/git-sync'),
  sync: () => api.post<GitSyncResult>('/git-sync'),
  restorePreview: () => api.get<RestorePreview>('/git-sync/restore/preview'),
  restore: (body: RestoreRequest) => api.post<RestoreResult>('/git-sync/restore', body),
}

// Shape returned by every background-scan trigger (import-pending / sync-now).
interface ScanRunResult {
  id: string
  status: string
  kind: string
  ranges: string[]
  devices_found: number
  started_at: string
  finished_at: string | null
  error: string | null
}

interface ConnectionTestResult {
  connected: boolean
  message: string
}

/** What every importer persists from Settings → auto-sync. */
interface SyncSettings {
  sync_enabled: boolean
  sync_interval: number
}

/** The wire types of one importer's five shared endpoints. */
interface ImporterShape {
  /** Body of /test-connection and /import-pending. */
  connection: object
  test: ConnectionTestResult
  /** GET/POST /config response. */
  config: object
  /** POST /config fields beyond `sync_enabled` / `sync_interval`. */
  save: object
  /** /import-pending response: a background run, or an inline result. */
  imported: unknown
  /** /sync-now response. */
  synced: unknown
}

/**
 * The endpoints every importer route module serves under `/<key>/…`
 * (backend `tests/test_importer_routes.py` holds them to it). Only the
 * auto-sync activation and the importer's own options are ever saved —
 * connection config and credentials are env-only and never sent.
 */
export function importerApi<T extends ImporterShape>(key: ImporterKey) {
  return {
    testConnection: (data: T['connection']) => api.post<T['test']>(`/${key}/test-connection`, data),
    importToPending: (data: T['connection']) => api.post<T['imported']>(`/${key}/import-pending`, data),
    getConfig: () => api.get<T['config']>(`/${key}/config`),
    saveConfig: (data: SyncSettings & T['save']) => api.post<T['config']>(`/${key}/config`, data),
    syncNow: () => api.post<T['synced']>(`/${key}/sync-now`),
  }
}

export interface ProxmoxConnection {
  host: string
  port: number
  token_id?: string
  token_secret?: string
  verify_tls?: boolean
  /** Inventory import only: bridges, guest NIC/VLAN links and storage. */
  include_network?: boolean
}

/** One env-configured Proxmox endpoint, for display. Never carries a token. */
export interface ProxmoxEndpointInfo {
  name: string
  host: string
  port: number
  verify_tls: boolean
}

export interface ProxmoxConfigData {
  host: string
  port: number
  verify_tls: boolean
  sync_enabled: boolean
  sync_interval: number
  /** Auto-sync imports bridges, guest NIC/VLAN links and storage too. */
  include_network: boolean
  token_configured: boolean
  /** Every endpoint auto-sync covers: PROXMOX_HOST, then PROXMOX_ENDPOINTS. */
  endpoints?: ProxmoxEndpointInfo[]
}

export const proxmoxApi = {
  ...importerApi<{
    connection: ProxmoxConnection
    test: ConnectionTestResult
    config: ProxmoxConfigData
    save: object
    imported: ScanRunResult
    /** One scan run per configured server, in sync order. */
    synced: ScanRunResult[]
  }>('proxmox'),

  importNetwork: (data: ProxmoxConnection) =>
    api.post<{
      nodes: import('@/components/proxmox/types').ProxmoxNode[]
      edges: import('@/components/proxmox/types').ProxmoxEdge[]
      device_count: number
    }>('/proxmox/import', data),
}

export interface UnraidConnection {
  host: string
  /** Omitted = 443 for HTTPS, 80 for HTTP. */
  port?: number
  api_key?: string
  use_https?: boolean
  verify_tls?: boolean
  /** Import (and list) stopped containers and VMs too. */
  include_offline?: boolean
}

export interface UnraidConfigData {
  host: string
  port: number
  use_https: boolean
  verify_tls: boolean
  sync_enabled: boolean
  sync_interval: number
  include_offline: boolean
  api_key_configured: boolean
}

export const unraidApi = {
  ...importerApi<{
    connection: UnraidConnection
    test: ConnectionTestResult
    config: UnraidConfigData
    save: { include_offline: boolean }
    imported: ScanRunResult
    synced: ScanRunResult
  }>('unraid'),

  importNetwork: (data: UnraidConnection) =>
    api.post<import('@/components/unraid/types').UnraidImportResponse>('/unraid/import', data),
}

export const designsApi = {
  list: () => api.get<import('@/types').Design[]>('/designs'),
  create: (data: { name: string; icon?: string; design_type?: string }) =>
    api.post<import('@/types').Design>('/designs', data),
  copy: (sourceId: string, data: { name: string; icon?: string }) =>
    api.post<import('@/types').Design>(`/designs/${sourceId}/copy`, data),
  update: (id: string, data: { name?: string; icon?: string }) =>
    api.put<import('@/types').Design>(`/designs/${id}`, data),
  delete: (id: string) => api.delete(`/designs/${id}`),
  /** Set the canvas list order; `ids` must name every design once. */
  reorder: (ids: string[]) => api.put('/designs/order', { ids }),
  /** The SNMP links joining two nodes of this design, for the link review. */
  discoveredLinks: (id: string) => api.get<DiscoveredLinksData>(`/designs/${id}/discovered-links`),
}

/** A discovered link between two nodes of a design, shaped as its edge would be. */
export interface DiscoveredLink {
  source: string
  target: string
  discovery_source: string
  type: string
  source_handle: string
  target_handle: string
  label: string | null
  speed: string | null
}

export interface DiscoveredLinksData {
  links: DiscoveredLink[]
  /** Nodes an import can name; only an edge between two of them can be stale. */
  tracked_nodes: string[]
  /** The link kinds compared; an edge from any other source is left alone. */
  sources: string[]
}

export const documentsApi = {
  list: (params?: { kind?: string; parent_id?: string; device_id?: string; tag?: string }) =>
    api.get<import('@/documentation/types').DocumentSummary[]>('/documents', { params }),
  get: (id: string) => api.get<import('@/documentation/types').Doc>(`/documents/${id}`),
  create: (data: {
    title: string
    kind?: string
    parent_id?: string | null
    device_id?: string | null
    node_id?: string | null
    design_id?: string | null
    template_id?: string | null
    body?: string
  }) => api.post<import('@/documentation/types').Doc>('/documents', data),
  update: (
    id: string,
    data: {
      title?: string
      icon?: string | null
      body?: string
      parent_id?: string | null
      sort_order?: number
      starred?: boolean
      is_homepage?: boolean
      reviewed?: boolean
      resync_facts?: boolean
    },
  ) => api.patch<import('@/documentation/types').Doc>(`/documents/${id}`, data),
  delete: (id: string) => api.delete(`/documents/${id}`),
  revisions: (id: string) =>
    api.get<import('@/documentation/types').DocRevision[]>(`/documents/${id}/revisions`),
  revision: (revisionId: string) =>
    api.get<import('@/documentation/types').DocRevision & { body: string }>(
      `/documents/revisions/${revisionId}`,
    ),
  restore: (id: string, revisionId: string) =>
    api.post<import('@/documentation/types').Doc>(`/documents/${id}/revisions/${revisionId}/restore`),
  backlinks: (id: string) =>
    api.get<import('@/documentation/types').DocBacklink[]>(`/documents/${id}/backlinks`),
  regenerate: (id: string) =>
    api.post<import('@/documentation/types').Doc>(`/documents/${id}/regenerate`),
  updatePreview: (
    id: string,
    resolutions: import('@/documentation/types').ResolutionItem[] = [],
  ) =>
    api.post<import('@/documentation/types').UpdatePreview>(`/documents/${id}/update-preview`, {
      resolutions,
    }),
  updateFromDevice: (
    id: string,
    preview_id: string,
    resolutions: import('@/documentation/types').ResolutionItem[] = [],
  ) =>
    api.post<import('@/documentation/types').Doc>(`/documents/${id}/update-from-device`, {
      preview_id,
      resolutions,
    }),
  search: (q: string, limit = 25) =>
    api.get<import('@/documentation/types').DocSearchResult>('/documents/search', {
      params: { q, limit },
    }),
  block: (block: string, deviceId: string) =>
    api.get<{ block: string; markdown: string }>('/documents/blocks', {
      params: { block, device_id: deviceId },
    }),
  coverage: () => api.get<import('@/documentation/types').DocCoverage>('/documents/coverage'),
  // A zip of `.md` files mirroring the tree. Fetched through axios rather than
  // a plain link so the Bearer header rides along.
  export: () => api.get<Blob>('/documents/export', { responseType: 'blob' }),
  scaffold: (data: { device_ids?: string[]; only_with_notes?: boolean }) =>
    api.post<{ created: import('@/documentation/types').DocumentSummary[]; skipped: number }>(
      '/documents/scaffold',
      data,
    ),
}

export const racksApi = {
  load: (designId: string) =>
    api.get<import('@/utils/rackSerializer').ApiRackState>('/racks', { params: { design_id: designId } }),
  save: (payload: import('@/utils/rackSerializer').RackSavePayload) =>
    api.post<{ saved: boolean }>('/racks/save', payload),
  inventory: (designId: string) =>
    api.get<{ items: import('@/utils/rackSerializer').ApiInventoryItem[] }>('/racks/inventory', {
      params: { design_id: designId },
    }),
}

export type ZigbeeImportJobStatus = 'running' | 'done' | 'error'

/** The MQTT broker fields both mesh importers (Zigbee, Z-Wave) send. */
export interface MqttConnection {
  mqtt_host: string
  mqtt_port: number
  mqtt_username?: string
  mqtt_password?: string
  mqtt_tls?: boolean
  mqtt_tls_insecure?: boolean
}

export interface ZigbeeConfigData {
  mqtt_host: string
  mqtt_port: number
  base_topic: string
  mqtt_tls: boolean
  sync_enabled: boolean
  sync_interval: number
  include_mesh_links: boolean
  host_configured: boolean
}

export interface ZwaveConfigData {
  mqtt_host: string
  mqtt_port: number
  prefix: string
  gateway_name: string
  mqtt_tls: boolean
  sync_enabled: boolean
  sync_interval: number
  host_configured: boolean
}

export interface ZigbeeConnection extends MqttConnection {
  base_topic?: string
  include_mesh_links?: boolean
}

export const zigbeeApi = {
  ...importerApi<{
    connection: ZigbeeConnection
    test: ConnectionTestResult
    config: ZigbeeConfigData
    save: { include_mesh_links: boolean }
    imported: ScanRunResult
    synced: ScanRunResult
  }>('zigbee'),

  importNetwork: (data: ZigbeeConnection) =>
    api.post<{ job_id: string; status: ZigbeeImportJobStatus }>('/zigbee/import', data),

  // Poll a canvas import started by importNetwork. The fetch runs server-side
  // so a slow mesh cannot outlive a reverse proxy's read timeout.
  getImportJob: (jobId: string) =>
    api.get<{
      job_id: string
      status: ZigbeeImportJobStatus
      result: {
        nodes: import('@/components/zigbee/types').ZigbeeNode[]
        edges: import('@/components/zigbee/types').ZigbeeEdge[]
        device_count: number
      } | null
    }>(`/zigbee/import/${jobId}`),
}

export interface ZwaveConnection extends MqttConnection {
  prefix?: string
  gateway_name?: string
}

export const zwaveApi = {
  ...importerApi<{
    connection: ZwaveConnection
    test: ConnectionTestResult
    config: ZwaveConfigData
    save: object
    imported: ScanRunResult
    synced: ScanRunResult
  }>('zwave'),

  importNetwork: (data: ZwaveConnection) =>
    api.post<{
      nodes: import('@/components/zwave/types').ZwaveNode[]
      edges: import('@/components/zwave/types').ZwaveEdge[]
      device_count: number
    }>('/zwave/import', data),
}

export interface UnifiImportModes {
  infrastructure: boolean
  known_clients: boolean
  active_clients: boolean
}

export interface UnifiConnection {
  host: string
  port: number
  site: string
  /** Sent as X-API-KEY instead of a login; wins over username/password. */
  api_key?: string
  username?: string
  password?: string
  verify_tls?: boolean
  modes?: UnifiImportModes
}

export interface UnifiConfigData {
  host: string
  port: number
  site: string
  verify_tls: boolean
  sync_enabled: boolean
  sync_interval: number
  credentials_configured: boolean
  modes: UnifiImportModes
}

export interface UnifiImportResult {
  device_count: number
  pending_created: number
  pending_updated: number
  infra_count: number
  client_count: number
}

export const unifiApi = importerApi<{
  connection: UnifiConnection
  // `counts` holds a row count per source queried, so the import UI can show
  // what a box would pull in before it is ticked.
  test: ConnectionTestResult & { counts: Partial<Record<keyof UnifiImportModes, number>> }
  config: UnifiConfigData
  save: { modes: UnifiImportModes }
  imported: UnifiImportResult
  synced: UnifiImportResult
}>('unifi')

export interface SnmpCredentials {
  version: '2c' | '3'
  community?: string
  v3_user?: string
  v3_auth_protocol?: 'MD5' | 'SHA' | 'SHA224' | 'SHA256' | 'SHA384' | 'SHA512'
  v3_auth_key?: string
  v3_priv_protocol?: 'none' | 'DES' | '3DES' | 'AES' | 'AES192' | 'AES256'
  v3_priv_key?: string
}

/** Beyond the LLDP neighbours, which are always read. */
export interface SnmpImportModes {
  /** Place hosts that send no LLDP from the switches' MAC tables. */
  endpoint_links: boolean
  /** Also add MAC-table hosts the inventory does not know (off: link known ones only). */
  unknown_endpoints: boolean
  /** A port holding more MACs is shared (unmanaged switch, AP) and skipped. 1–64. */
  edge_port_max_macs: number
}

export interface SnmpConnection {
  /** Switches / routers to walk, one host or IP each. */
  targets: string[]
  port?: number
  /** Omitted: the server's credential, which it only sends to its SNMP_HOSTS. */
  credentials?: SnmpCredentials
  modes?: SnmpImportModes
}

/** A port skipped for holding more MACs than the limit. */
export interface SnmpSharedPort {
  switch: string
  port: string
  macs: number
}

/** How one target answered. */
export interface SnmpTargetResult {
  host: string
  ok: boolean
  error: string | null
  name: string | null
  neighbours: number
  /** Hosts placed on this switch from its MAC table. */
  endpoints: number
}

export interface SnmpConfigData {
  hosts: string[]
  port: number
  version: '2c' | '3'
  credentials_configured: boolean
  sync_enabled: boolean
  sync_interval: number
  /** What auto-sync and Re-sync now read beyond LLDP. */
  modes: SnmpImportModes
}

export interface SnmpImportResult {
  device_count: number
  pending_created: number
  pending_updated: number
  link_count: number
  /** MAC-table hosts linked to a switch port. */
  endpoint_count: number
  endpoints_created: number
  targets: SnmpTargetResult[]
  shared_ports: SnmpSharedPort[]
}

export const snmpApi = importerApi<{
  connection: SnmpConnection
  test: ConnectionTestResult & { targets: SnmpTargetResult[]; shared_ports: SnmpSharedPort[] }
  config: SnmpConfigData
  save: { modes: SnmpImportModes }
  imported: SnmpImportResult
  synced: SnmpImportResult
}>('snmp')

export interface OmadaImportModes {
  infrastructure: boolean
  clients: boolean
}

export interface OmadaConnection {
  url: string
  omada_id?: string
  client_id?: string
  client_secret?: string
  site?: string
  verify_tls?: boolean
  modes?: OmadaImportModes
}

export interface OmadaConfigData {
  url: string
  omada_id: string
  site: string
  verify_tls: boolean
  sync_enabled: boolean
  sync_interval: number
  credentials_configured: boolean
  modes: OmadaImportModes
}

export interface OmadaImportResult {
  device_count: number
  pending_created: number
  pending_updated: number
  infra_count: number
  client_count: number
}

export const omadaApi = importerApi<{
  connection: OmadaConnection
  // `counts` holds a row count per source queried, so the import UI can show
  // what a box would pull in before it is ticked.
  test: ConnectionTestResult & { counts: Partial<Record<keyof OmadaImportModes, number>> }
  config: OmadaConfigData
  save: { modes: OmadaImportModes }
  imported: OmadaImportResult
  synced: OmadaImportResult
}>('omada')

export interface OpnsenseImportModes {
  /** The firewall itself, with its interfaces. */
  infrastructure: boolean
  /** Every MAC holding a DHCP lease. */
  dhcp_clients: boolean
  /** Hosts only the ARP table knows (fixed addresses). */
  arp_clients: boolean
}

export interface OpnsenseConnection {
  url: string
  // Blank falls back to the server env, for OPNSENSE_URL only.
  api_key?: string
  api_secret?: string
  verify_tls?: boolean
  modes?: OpnsenseImportModes
}

export interface OpnsenseConfigData {
  url: string
  verify_tls: boolean
  sync_enabled: boolean
  sync_interval: number
  credentials_configured: boolean
  modes: OpnsenseImportModes
}

export interface OpnsenseImportResult {
  device_count: number
  pending_created: number
  pending_updated: number
  infra_count: number
  client_count: number
}

export interface OpnsenseCounts {
  infrastructure: number
  clients: number
  /** The DHCP servers holding leases: dnsmasq, kea, isc. */
  dhcp_servers: string[]
}

export const opnsenseApi = importerApi<{
  connection: OpnsenseConnection
  test: ConnectionTestResult & { counts: OpnsenseCounts | null }
  config: OpnsenseConfigData
  save: { modes: OpnsenseImportModes }
  imported: OpnsenseImportResult
  synced: OpnsenseImportResult
}>('opnsense')

export interface PfsenseImportModes {
  /** The firewall itself, with its interfaces. */
  infrastructure: boolean
  /** Every MAC holding a DHCP lease. */
  dhcp_clients: boolean
  /** Hosts only the ARP table knows (fixed addresses). */
  arp_clients: boolean
}

export interface PfsenseConnection {
  url: string
  // Blank falls back to the server env, for PFSENSE_URL only.
  api_key?: string
  verify_tls?: boolean
  modes?: PfsenseImportModes
}

export interface PfsenseConfigData {
  url: string
  verify_tls: boolean
  sync_enabled: boolean
  sync_interval: number
  credentials_configured: boolean
  modes: PfsenseImportModes
}

export interface PfsenseImportResult {
  device_count: number
  pending_created: number
  pending_updated: number
  infra_count: number
  client_count: number
}

export interface PfsenseCounts {
  infrastructure: number
  clients: number
}

export const pfsenseApi = importerApi<{
  connection: PfsenseConnection
  test: ConnectionTestResult & { counts: PfsenseCounts | null }
  config: PfsenseConfigData
  save: { modes: PfsenseImportModes }
  imported: PfsenseImportResult
  synced: PfsenseImportResult
}>('pfsense')

export interface TailscaleFilters {
  include_shared: boolean
  tags: string[]
}

export interface TailscaleConnection extends Partial<TailscaleFilters> {
  // Blank falls back to the server env; one credential is enough.
  api_key?: string
  oauth_client_id?: string
  oauth_client_secret?: string
  tailnet?: string
}

export interface TailscaleConfigData extends TailscaleFilters {
  tailnet: string
  sync_enabled: boolean
  sync_interval: number
  credentials_configured: boolean
}

export interface TailscaleImportResult {
  device_count: number
  pending_created: number
  pending_updated: number
  online_count: number
}

export const tailscaleApi = importerApi<{
  connection: TailscaleConnection
  test: ConnectionTestResult & { device_count: number }
  config: TailscaleConfigData
  save: TailscaleFilters
  imported: TailscaleImportResult
  synced: TailscaleImportResult
}>('tailscale')
