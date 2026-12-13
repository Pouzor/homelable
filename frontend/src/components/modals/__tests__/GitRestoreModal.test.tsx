import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import type { RestorePreview, RestoreResult } from '@/api/client'
import { useGitRestoreStore } from '@/stores/gitRestoreStore'
import { useCanvasStore } from '@/stores/canvasStore'
import { useRackStore } from '@/rack/store'
import { GitRestoreModal } from '../GitRestoreModal'

const counts = (over = {}) => ({ git_only: 0, local_only: 0, changed: 0, unchanged: 0, ...over })

const MERGE: RestorePreview = {
  commit: 'abc1234def',
  mode: 'merge',
  categories: {
    documents: {
      counts: counts({ changed: 1, local_only: 1 }),
      items: [
        { id: 'd1', label: 'VLAN plan', status: 'changed' },
        { id: 'd2', label: 'Scratch', status: 'local_only' },
      ],
    },
    settings: { counts: counts({ unchanged: 1 }), items: [{ id: 'settings', label: 'Saved settings', status: 'unchanged' }] },
  },
  missing: [],
  redactions: [],
  warnings: [],
}

const RESULT: RestoreResult = {
  commit: 'abc1234def',
  backup_path: '/data/backups/homelab-20261211.db',
  applied: { documents: 1 },
  removed: {},
  skipped: ['Document “Old”: another local document is the homepage'],
  relinked: 2,
}

const apply = vi.fn(async () => null)
const loadPreview = vi.fn(async () => {})
const close = vi.fn()

function setup(state: Partial<ReturnType<typeof useGitRestoreStore.getState>>) {
  useGitRestoreStore.setState({
    phase: 'ready', preview: MERGE, decisions: {}, overrides: {}, prune: false, result: null, error: null,
    apply, loadPreview, close,
    ...state,
  })
  return render(<GitRestoreModal />)
}

beforeEach(() => {
  vi.clearAllMocks()
  useCanvasStore.setState({ hasUnsavedChanges: false })
  useRackStore.setState({ hasUnsavedChanges: false })
  // The real store actions, so the toggles change state the modal re-renders from.
  const real = useGitRestoreStore.getInitialState()
  useGitRestoreStore.setState({ setDecision: real.setDecision, setOverride: real.setOverride, setPrune: real.setPrune })
})

describe('GitRestoreModal', () => {
  it('renders nothing while closed', () => {
    setup({ phase: 'closed', preview: null })
    expect(screen.queryByText('Restore from git')).toBeNull()
  })

  it('says it is reading the repository, with Apply disabled', () => {
    setup({ phase: 'loading', preview: null })
    expect(screen.getByText('Reading the repository…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  })

  it('offers to read again after an error', () => {
    setup({ phase: 'error', preview: null, error: 'Nothing to restore' })
    expect(screen.getByRole('alert')).toHaveTextContent('Nothing to restore')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(loadPreview).toHaveBeenCalledTimes(1)
  })

  it('lists the categories with their counts, and keeps Apply off until something is chosen', () => {
    setup({})
    const rows = screen.getByRole('list', { name: 'Restore choices' })
    expect(within(rows).getByText('Documents')).toBeInTheDocument()
    expect(within(rows).getByText('~1 changed')).toBeInTheDocument()
    expect(within(rows).getByText('−1 only here')).toBeInTheDocument()
    expect(within(rows).getByText('Up to date')).toBeInTheDocument()
    // A category with nothing to change offers no choice.
    expect(screen.queryByRole('group', { name: 'Settings choice' })).toBeNull()
    expect(screen.getByText('Nothing selected to restore.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  })

  it('counts what Use git will do, pruning included, and applies it', () => {
    setup({})
    const group = screen.getByRole('group', { name: 'Documents choice' })
    fireEvent.click(within(group).getByRole('button', { name: 'Use git' }))
    expect(screen.getByText(/1 item\(s\) from git\./)).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Remove local-only items'))
    expect(screen.getByText(/1 item\(s\) from git, 1 removed\./)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(apply).toHaveBeenCalledTimes(1)
  })

  it('lets one item differ from its category', () => {
    setup({ decisions: { documents: 'git' } })
    fireEvent.click(screen.getByRole('button', { name: 'Show Documents items' }))
    const item = screen.getByRole('group', { name: 'VLAN plan choice' })
    expect(within(item).getByRole('button', { name: 'Use git' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('will be replaced')).toBeInTheDocument()
    fireEvent.click(within(item).getByRole('button', { name: 'Keep local' }))
    expect(useGitRestoreStore.getState().overrides).toEqual({ documents: { d1: 'local' } })
    expect(screen.getByText('Nothing selected to restore.')).toBeInTheDocument()
  })

  it('shows the warnings', () => {
    setup({ preview: { ...MERGE, warnings: ['Passwords inside URLs were masked in this backup'] } })
    expect(screen.getByRole('list', { name: 'Restore warnings' })).toHaveTextContent('Passwords inside URLs were masked')
  })

  it('restores everything into an empty instance', () => {
    setup({ preview: { ...MERGE, mode: 'empty' }, decisions: { documents: 'git', settings: 'git' } })
    expect(screen.getByText(/This instance is empty/)).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Restore choices' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Restore everything' }))
    expect(apply).toHaveBeenCalledTimes(1)
  })

  it('warns that unsaved canvas changes will be lost', () => {
    useCanvasStore.setState({ hasUnsavedChanges: true })
    setup({})
    expect(screen.getByText(/unsaved changes/)).toBeInTheDocument()
  })

  it('shows the error of a refused restore with a way to read again', () => {
    setup({ error: 'The backup changed since the preview — preview it again' })
    fireEvent.click(screen.getByRole('button', { name: 'Read again' }))
    expect(loadPreview).toHaveBeenCalledTimes(1)
  })

  it('disables everything while the restore is written', () => {
    setup({ phase: 'applying', decisions: { documents: 'git' } })
    expect(screen.getByRole('button', { name: 'Restoring…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  })

  it('reports the outcome, the database copy and what was skipped', () => {
    setup({ phase: 'done', result: RESULT })
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Documents: 1 restored')
    expect(status).toHaveTextContent('2 link(s) to something no longer here were cleared.')
    expect(status).toHaveTextContent('another local document is the homepage')
    expect(status).toHaveTextContent('/data/backups/homelab-20261211.db')
    expect(screen.getByRole('button', { name: 'Reload Homelable' })).toBeInTheDocument()
  })
})
