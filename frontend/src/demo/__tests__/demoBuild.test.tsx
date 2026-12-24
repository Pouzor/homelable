/**
 * The app as the demo build compiles it. The flags are read at module load, so
 * each test stubs them and imports afresh.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

beforeEach(() => {
  vi.stubEnv('VITE_STANDALONE', 'true')
  vi.stubEnv('VITE_DEMO', 'true')
  vi.resetModules()
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const currentNotice = async () => (await import('../store')).useDemoNoticeStore.getState().feature
const noop = () => {}

it('the sidebar shows the backend features but no logout, and opens Documentation', async () => {
  const { Sidebar } = await import('@/components/panels/Sidebar')
  render(
    <Sidebar
      onAddNode={noop} onAddGroupRect={noop} onAddText={noop} onScan={noop} onOpenImports={noop}
      onSave={noop} onOpenSettings={noop} onOpenHistory={noop} onOpenInventory={noop}
    />,
  )
  for (const label of ['Device Inventory', 'Scan History', 'Scan Network', 'Import from…', 'Total']) {
    expect(screen.getByText(label)).toBeInTheDocument()
  }
  expect(screen.queryByText('Logout')).not.toBeInTheDocument()
  fireEvent.click(screen.getByText('Documentation'))
  expect(await currentNotice()).toBeNull()
  const { useUiStore } = await import('@/stores/uiStore')
  expect(useUiStore.getState().view).toBe('documentation')
})

it('the logo leads back to the website', async () => {
  const { Logo } = await import('@/components/ui/Logo')
  render(<Logo />)
  expect(screen.getByRole('link', { name: 'Back to homelable.net' })).toHaveAttribute('href', '/')
})

it('the toolbar offers View, and explains link review and git sync', async () => {
  const { Toolbar } = await import('@/components/panels/Toolbar')
  const onViewOnly = vi.fn()
  render(
    <Toolbar
      onSave={noop} onAutoLayout={noop} onExport={noop} onChangeStyle={noop} onUndo={noop} onRedo={noop}
      onShortcuts={noop} onExportYaml={noop} onImportYaml={noop} onViewOnly={onViewOnly}
    />,
  )
  fireEvent.click(screen.getByText('View'))
  expect(onViewOnly).toHaveBeenCalled()
  fireEvent.click(screen.getByText('Link review'))
  expect(await currentNotice()).toBe('link-review')
  fireEvent.click(screen.getByText('Sync'))
  expect(await currentNotice()).toBe('git-sync')
})

it('the rack toolbar explains Import links', async () => {
  const { RackToolbarActions } = await import('@/components/panels/RackToolbarActions')
  render(<RackToolbarActions />)
  fireEvent.click(screen.getByText('Import links'))
  expect(await currentNotice()).toBe('rack-import-links')
})

it('answers the documentation itself and rejects any other request', async () => {
  const { authApi, documentsApi, liveviewApi, scanApi } = await import('@/api/client')
  expect((await documentsApi.list()).data.length).toBeGreaterThan(5)
  await expect(documentsApi.get('nope')).rejects.toMatchObject({ response: { status: 404 } })
  await expect(documentsApi.export()).rejects.toThrow()
  await expect(scanApi.trigger()).rejects.toThrow('no backend')
  await expect(authApi.config()).rejects.toThrow('no backend')
  await expect(liveviewApi.load('key')).rejects.toThrow('no backend')
})

it('does not look for a newer release', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
  const { useLatestRelease } = await import('@/hooks/useLatestRelease')
  const Probe = () => <>{String(useLatestRelease('4.0.0').hasUpdate)}</>
  render(<Probe />)
  expect(screen.getByText('false')).toBeInTheDocument()
  expect(fetchSpy).not.toHaveBeenCalled()
})

it('the tour keeps the steps it can show, without opening what it cannot run', async () => {
  const { getSteps } = await import('@/walkthrough/steps')
  const byId = new Map(getSteps(true, true).map((s) => [s.id, s]))
  expect(byId.get('scan')?.action).toBeUndefined()
  expect(byId.get('scan')?.anchor).toBeDefined()
  expect(byId.get('docs-write')?.action).toBe('openDocumentation')
  expect(byId.get('imports')?.action).toBe('openImportPicker')
  expect(byId.get('inventory')?.action).toBe('openInventoryDemo')
  expect(byId.has('scan-history')).toBe(false)
  expect(byId.get('style')?.action).toBe('openStyle')
})

it('the documentation store opens the homepage, and a device page from the canvas', async () => {
  const { useDocsStore } = await import('@/documentation/store')
  expect(await useDocsStore.getState().openHome()).toBe(true)
  expect(useDocsStore.getState().openDoc?.title).toBe('Home')
  expect(await useDocsStore.getState().openForDevice('demo-jellyfin', 'jellyfin')).toBe(true)
  expect(useDocsStore.getState().openDoc?.body).toContain('| IP | 192.168.1.64 |')
})

it('the inventory places a device on the canvas, linked to its neighbours', async () => {
  const { seedDemo, DEMO_DESIGN_IDS } = await import('../seed')
  seedDemo()
  const storage = await import('@/utils/standaloneStorage')
  const { useDesignStore } = await import('@/stores/designStore')
  const { useCanvasStore } = await import('@/stores/canvasStore')
  useDesignStore.getState().setDesigns(storage.listDesigns())
  useDesignStore.getState().setActiveDesign(DEMO_DESIGN_IDS.network)
  const canvas = storage.loadCanvas(DEMO_DESIGN_IDS.network)!
  useCanvasStore.getState().loadCanvas(canvas.nodes, canvas.edges)
  const { DeviceInventoryModal } = await import('@/components/modals/DeviceInventoryModal')
  render(<DeviceInventoryModal open onClose={noop} />)

  fireEvent.click(await screen.findByText('docker-01'))
  // By text: a role query walks the whole inventory, which timed out in CI.
  fireEvent.click(await screen.findByText('Put in current Canvas'))
  await waitFor(() => expect(useCanvasStore.getState().nodes.some((n) => n.data.device_id === 'demo-docker')).toBe(true))
  const node = useCanvasStore.getState().nodes.find((n) => n.data.device_id === 'demo-docker')!
  expect(useCanvasStore.getState().edges.some((e) => e.source === 'net-sw-core' && e.target === node.id)).toBe(true)
})
