import { create } from 'zustand'
import {
  gitSyncApi,
  type RestoreCategory,
  type RestoreChoice,
  type RestorePreview,
  type RestoreResult,
} from '@/api/client'
import { allFromGit, type Decisions, type Overrides } from '@/utils/gitRestore'

/**
 * Restore from the git sync repository: preview what the branch tip holds
 * against this instance, choose per category (and per item), then apply.
 *
 * Full mode only — the restore writes the server's database.
 */
type Phase = 'closed' | 'loading' | 'ready' | 'applying' | 'done' | 'error'

interface GitRestoreState {
  phase: Phase
  preview: RestorePreview | null
  decisions: Decisions
  overrides: Overrides
  prune: boolean
  result: RestoreResult | null
  error: string | null
  /** Open the modal and read the repository. */
  open: () => Promise<void>
  close: () => void
  /** Read the repository again (after an error, or a moved branch). */
  loadPreview: () => Promise<void>
  setDecision: (category: RestoreCategory, choice: RestoreChoice) => void
  /** One item's choice; null drops the override so the item follows its category. */
  setOverride: (category: RestoreCategory, itemId: string, choice: RestoreChoice | null) => void
  setPrune: (prune: boolean) => void
  apply: () => Promise<RestoreResult | null>
}

function errorDetail(error: unknown, fallback: string): string {
  const detail = (error as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
  return typeof detail === 'string' ? detail : fallback
}

const CLEARED = { preview: null, decisions: {}, overrides: {}, prune: false, result: null, error: null }

export const useGitRestoreStore = create<GitRestoreState>()((set, get) => ({
  phase: 'closed',
  ...CLEARED,

  open: async () => {
    set({ ...CLEARED, phase: 'loading' })
    await get().loadPreview()
  },

  close: () => {
    // Never mid-write: the request would finish with nobody to report it.
    if (get().phase === 'applying') return
    set({ ...CLEARED, phase: 'closed' })
  },

  loadPreview: async () => {
    set({ ...CLEARED, phase: 'loading' })
    try {
      const { data } = await gitSyncApi.restorePreview()
      if (get().phase !== 'loading') return // closed meanwhile
      // An empty instance takes everything; otherwise nothing moves until chosen.
      set({ phase: 'ready', preview: data, decisions: data.mode === 'empty' ? allFromGit(data) : {} })
    } catch (error) {
      if (get().phase !== 'loading') return
      set({ phase: 'error', error: errorDetail(error, 'Could not read the repository') })
    }
  },

  setDecision: (category, choice) => {
    // A new category choice resets its items: every override would now agree or be surprising.
    const overrides = { ...get().overrides }
    delete overrides[category]
    set({ decisions: { ...get().decisions, [category]: choice }, overrides })
  },

  setOverride: (category, itemId, choice) => {
    const current = { ...(get().overrides[category] ?? {}) }
    if (choice === null) delete current[itemId]
    else current[itemId] = choice
    set({ overrides: { ...get().overrides, [category]: current } })
  },

  setPrune: (prune) => set({ prune }),

  apply: async () => {
    const { preview, decisions, overrides, prune, phase } = get()
    if (!preview || phase !== 'ready') return null
    set({ phase: 'applying', error: null })
    try {
      const { data } = await gitSyncApi.restore({
        commit: preview.commit,
        decisions,
        overrides,
        prune_local_only: prune,
      })
      set({ phase: 'done', result: data })
      return data
    } catch (error) {
      // Nothing was written (409, refused) or it was rolled back (500): the
      // choices stay, so the user can retry or read the repository again.
      set({ phase: 'ready', error: errorDetail(error, 'The restore failed') })
      return null
    }
  },
}))
