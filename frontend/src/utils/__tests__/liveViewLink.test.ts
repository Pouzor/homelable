import { describe, it, expect, vi, beforeEach } from 'vitest'

const { getConfig } = vi.hoisted(() => ({ getConfig: vi.fn() }))
vi.mock('@/api/client', () => ({ liveviewApi: { getConfig } }))
vi.mock('sonner', async () => (await import('@/test/mocks')).mockSonner())

import { toast } from 'sonner'
import { openLiveView } from '../liveViewLink'

const open = vi.spyOn(window, 'open').mockImplementation(() => null)

beforeEach(() => vi.clearAllMocks())

describe('openLiveView', () => {
  it('opens the standalone view of the design without asking for a key', async () => {
    await openLiveView('d 1', true)
    expect(open).toHaveBeenCalledWith('/view?design=d%201', '_blank', 'noopener,noreferrer')
    await openLiveView(null, true)
    expect(open).toHaveBeenLastCalledWith('/view', '_blank', 'noopener,noreferrer')
    expect(getConfig).not.toHaveBeenCalled()
  })

  it('builds the keyed link to the design in full mode', async () => {
    getConfig.mockResolvedValue({ data: { enabled: true, key: 'k&1' } })
    await openLiveView('d1', false)
    expect(open).toHaveBeenCalledWith('/view?key=k%261&design=d1', '_blank', 'noopener,noreferrer')
  })

  it('explains a disabled live view instead of opening a dead tab', async () => {
    getConfig.mockResolvedValue({ data: { enabled: false, key: null } })
    await openLiveView('d1', false)
    expect(open).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('LIVEVIEW_KEY'))
  })

  it('reports a failed config request', async () => {
    getConfig.mockRejectedValue(new Error('down'))
    await openLiveView('d1', false)
    expect(open).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('Failed to open live view')
  })
})
