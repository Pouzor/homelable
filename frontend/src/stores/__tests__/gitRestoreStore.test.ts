import { describe, it, expect, beforeEach, vi } from 'vitest'
import { gitSyncApi, type RestorePreview, type RestoreResult } from '@/api/client'
import { useGitRestoreStore } from '../gitRestoreStore'

vi.mock('@/api/client', () => ({
  gitSyncApi: { status: vi.fn(), sync: vi.fn(), restorePreview: vi.fn(), restore: vi.fn() },
}))

const counts = { git_only: 1, local_only: 0, changed: 0, unchanged: 0 }

const MERGE: RestorePreview = {
  commit: 'abc1234def',
  mode: 'merge',
  categories: {
    documents: { counts, items: [{ id: 'd1', label: 'Notes', status: 'git_only' }] },
    inventory: { counts, items: [{ id: 'i1', label: 'nas', status: 'git_only' }] },
  },
  missing: [],
  redactions: [],
  warnings: [],
}

const RESULT: RestoreResult = {
  commit: 'abc1234def',
  backup_path: '/data/backups/homelab-1.db',
  applied: { documents: 1 },
  removed: {},
  skipped: [],
  relinked: 0,
}

const ok = <T,>(data: T) => ({ data }) as never
const fail = (status: number, detail: string) => Object.assign(new Error(detail), { response: { status, data: { detail } } })

beforeEach(() => {
  vi.clearAllMocks()
  useGitRestoreStore.setState({
    phase: 'closed', preview: null, decisions: {}, overrides: {}, prune: false, result: null, error: null,
  })
})

describe('gitRestoreStore', () => {
  it('opens on a merge preview with nothing chosen', async () => {
    vi.mocked(gitSyncApi.restorePreview).mockResolvedValue(ok(MERGE))
    await useGitRestoreStore.getState().open()
    const state = useGitRestoreStore.getState()
    expect(state.phase).toBe('ready')
    expect(state.preview).toEqual(MERGE)
    expect(state.decisions).toEqual({})
  })

  it('chooses git for everything on an empty instance', async () => {
    vi.mocked(gitSyncApi.restorePreview).mockResolvedValue(ok({ ...MERGE, mode: 'empty' }))
    await useGitRestoreStore.getState().open()
    expect(useGitRestoreStore.getState().decisions).toEqual({ documents: 'git', inventory: 'git' })
  })

  it('reports the server detail when the repository cannot be read', async () => {
    vi.mocked(gitSyncApi.restorePreview).mockRejectedValue(fail(404, 'Nothing to restore'))
    await useGitRestoreStore.getState().open()
    expect(useGitRestoreStore.getState().phase).toBe('error')
    expect(useGitRestoreStore.getState().error).toBe('Nothing to restore')
  })

  it('ignores a preview that arrives after the modal was closed', async () => {
    let resolve: (v: unknown) => void = () => {}
    vi.mocked(gitSyncApi.restorePreview).mockReturnValue(new Promise((r) => { resolve = r }) as never)
    const opening = useGitRestoreStore.getState().open()
    useGitRestoreStore.getState().close()
    resolve(ok(MERGE))
    await opening
    expect(useGitRestoreStore.getState().phase).toBe('closed')
    expect(useGitRestoreStore.getState().preview).toBeNull()
  })

  it('a category choice drops that category’s item overrides', () => {
    const store = useGitRestoreStore.getState()
    store.setOverride('documents', 'd1', 'git')
    store.setOverride('inventory', 'i1', 'git')
    store.setDecision('documents', 'git')
    expect(useGitRestoreStore.getState().decisions).toEqual({ documents: 'git' })
    expect(useGitRestoreStore.getState().overrides).toEqual({ inventory: { i1: 'git' } })
  })

  it('a null override puts the item back on its category', () => {
    const store = useGitRestoreStore.getState()
    store.setOverride('documents', 'd1', 'git')
    store.setOverride('documents', 'd1', null)
    expect(useGitRestoreStore.getState().overrides).toEqual({ documents: {} })
  })

  it('applies the previewed commit with the choices', async () => {
    vi.mocked(gitSyncApi.restorePreview).mockResolvedValue(ok(MERGE))
    vi.mocked(gitSyncApi.restore).mockResolvedValue(ok(RESULT))
    await useGitRestoreStore.getState().open()
    const store = useGitRestoreStore.getState()
    store.setDecision('documents', 'git')
    store.setOverride('inventory', 'i1', 'git')
    store.setPrune(true)
    const result = await useGitRestoreStore.getState().apply()
    expect(gitSyncApi.restore).toHaveBeenCalledWith({
      commit: 'abc1234def',
      decisions: { documents: 'git' },
      overrides: { inventory: { i1: 'git' } },
      prune_local_only: true,
    })
    expect(result).toEqual(RESULT)
    expect(useGitRestoreStore.getState().phase).toBe('done')
    expect(useGitRestoreStore.getState().result).toEqual(RESULT)
  })

  it('keeps the choices and shows the error when the restore is refused', async () => {
    vi.mocked(gitSyncApi.restorePreview).mockResolvedValue(ok(MERGE))
    vi.mocked(gitSyncApi.restore).mockRejectedValue(fail(409, 'The backup changed since the preview'))
    await useGitRestoreStore.getState().open()
    useGitRestoreStore.getState().setDecision('documents', 'git')
    expect(await useGitRestoreStore.getState().apply()).toBeNull()
    const state = useGitRestoreStore.getState()
    expect(state.phase).toBe('ready')
    expect(state.error).toBe('The backup changed since the preview')
    expect(state.decisions).toEqual({ documents: 'git' })
  })

  it('does not apply without a preview', async () => {
    expect(await useGitRestoreStore.getState().apply()).toBeNull()
    expect(gitSyncApi.restore).not.toHaveBeenCalled()
  })

  it('cannot be closed while a restore is being written', () => {
    useGitRestoreStore.setState({ phase: 'applying', preview: MERGE })
    useGitRestoreStore.getState().close()
    expect(useGitRestoreStore.getState().phase).toBe('applying')
  })
})
