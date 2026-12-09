import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { AutoSyncSection } from '../AutoSyncSection'
import { clampSyncInterval, useAutoSync, type AutoSyncSpec } from '../useAutoSync'

vi.mock('sonner', async () => (await import('@/test/mocks')).mockSonner())
import { toast } from 'sonner'

interface Config { sync_enabled: boolean; sync_interval: number; ready: boolean; tags: string[] }

const api = { getConfig: vi.fn(), saveConfig: vi.fn(), syncNow: vi.fn() }
const SPEC: AutoSyncSpec<Config, { n: number }, { tags: string }> = {
  key: 'tailscale',
  api,
  initial: { tags: '' },
  extra: (c) => ({ tags: c.tags.join(', ') }),
  payload: (e) => ({ tags: e.tags.split(',').map((t) => t.trim()).filter(Boolean) }),
  synced: (r) => `Synced ${r.n}`,
}

function Harness(props: { syncDisabled?: boolean; syncBlocked?: React.ReactNode }) {
  const sync = useAutoSync(true, SPEC)
  return (
    <>
      <AutoSyncSection
        importer="tailscale"
        sync={sync}
        ready={sync.config?.ready ?? false}
        missing="Set TAILSCALE_API_KEY"
        {...props}
      >
        <input aria-label="tags" value={sync.extra.tags} onChange={(e) => { const tags = e.target.value; sync.setExtra(() => ({ tags })) }} />
      </AutoSyncSection>
      <button onClick={() => void sync.save()}>Save</button>
    </>
  )
}

const loaded = (over: Partial<Config> = {}) =>
  api.getConfig.mockResolvedValue({ data: { sync_enabled: true, sync_interval: 900, ready: true, tags: ['tag:a'], ...over } })

const apiError = (detail: string) =>
  Object.assign(new Error('Request failed with status code 502'), { response: { status: 502, data: { detail } } })

describe('clampSyncInterval', () => {
  it('keeps the interval inside what every importer accepts', () => {
    expect([clampSyncInterval(5), clampSyncInterval(900.4), clampSyncInterval(10 ** 6)]).toEqual([300, 900, 86400])
  })
})

describe('AutoSyncSection with useAutoSync', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.saveConfig.mockResolvedValue({ data: {} })
    api.syncNow.mockResolvedValue({ data: { n: 3 } })
  })

  it('renders nothing, and saves nothing, while the importer is unavailable', async () => {
    api.getConfig.mockRejectedValue(new Error('not configured'))
    render(<Harness />)
    await waitFor(() => expect(api.getConfig).toHaveBeenCalled())
    expect(screen.queryByText('Tailscale auto-sync')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(api.saveConfig).not.toHaveBeenCalled()
  })

  it('shows what to set instead of the controls when the env lacks it', async () => {
    loaded({ ready: false })
    render(<Harness />)
    expect(await screen.findByText('Set TAILSCALE_API_KEY')).toBeInTheDocument()
    expect(screen.queryByLabelText('Toggle Tailscale auto-sync')).toBeNull()
  })

  it('hydrates the form and saves it, extras as the API takes them', async () => {
    loaded()
    render(<Harness />)
    expect(await screen.findByLabelText('Toggle Tailscale auto-sync')).toBeChecked()
    expect(screen.getByLabelText('Tailscale sync interval')).toHaveValue(900)
    expect(screen.getByLabelText('tags')).toHaveValue('tag:a')
    fireEvent.change(screen.getByLabelText('tags'), { target: { value: 'tag:a, tag:b ,' } })
    fireEvent.click(screen.getByLabelText('Toggle Tailscale auto-sync'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.saveConfig).toHaveBeenCalledWith({
      sync_enabled: false, sync_interval: 900, tags: ['tag:a', 'tag:b'],
    }))
  })

  it.each([[100, 300], [999999, 86400]])('clamps a typed interval of %i to %i on save', async (typed, saved) => {
    loaded()
    render(<Harness />)
    fireEvent.change(await screen.findByLabelText('Tailscale sync interval'), { target: { value: String(typed) } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.saveConfig.mock.calls[0][0].sync_interval).toBe(saved))
    expect(screen.getByLabelText('Tailscale sync interval')).toHaveValue(saved)
  })

  it('reports what Re-sync now did', async () => {
    loaded()
    render(<Harness />)
    fireEvent.click(await screen.findByRole('button', { name: 'Re-sync now' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Synced 3'))
  })

  it("shows the backend's reason, not axios' status line, when Re-sync now fails", async () => {
    loaded()
    api.syncNow.mockRejectedValue(apiError('Tailscale rejected the credential'))
    render(<Harness />)
    fireEvent.click(await screen.findByRole('button', { name: 'Re-sync now' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'Failed to run Tailscale sync — Tailscale rejected the credential',
    ))
  })

  it('greys Re-sync now out, or replaces it, when the importer says so', async () => {
    loaded()
    const { unmount } = render(<Harness syncDisabled />)
    expect(await screen.findByRole('button', { name: 'Re-sync now' })).toBeDisabled()
    unmount()
    render(<Harness syncBlocked={<p>Set TAILSCALE_TAILNET first</p>} />)
    expect(await screen.findByText('Set TAILSCALE_TAILNET first')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Re-sync now' })).toBeNull()
  })
})
