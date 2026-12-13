import { describe, it, expect } from 'vitest'
import type { RestoreItem, RestorePreview } from '@/api/client'
import { allFromGit, choiceFor, hasDifferences, itemAction, restoreSummary } from '../gitRestore'

const item = (id: string, status: RestoreItem['status']): RestoreItem => ({ id, label: id, status })

const counts = { git_only: 0, local_only: 0, changed: 0, unchanged: 0 }

const PREVIEW: RestorePreview = {
  commit: 'abc1234',
  mode: 'merge',
  categories: {
    documents: {
      counts: { ...counts, git_only: 1, changed: 1, local_only: 1, unchanged: 1 },
      items: [item('new', 'git_only'), item('edited', 'changed'), item('mine', 'local_only'), item('same', 'unchanged')],
    },
    media: { counts: { ...counts, git_only: 1 }, items: [item('a.png', 'git_only')] },
    settings: { counts: { ...counts, unchanged: 1 }, items: [item('settings', 'unchanged')] },
  },
  missing: ['history', 'inventory'],
  redactions: [],
  warnings: [],
}

describe('choiceFor', () => {
  it('is local unless the category or the item says git', () => {
    expect(choiceFor('documents', 'x', {}, {})).toBe('local')
    expect(choiceFor('documents', 'x', { documents: 'git' }, {})).toBe('git')
  })

  it('lets an item override its category, both ways', () => {
    expect(choiceFor('documents', 'x', { documents: 'git' }, { documents: { x: 'local' } })).toBe('local')
    expect(choiceFor('documents', 'x', {}, { documents: { x: 'git' } })).toBe('git')
  })
})

describe('itemAction', () => {
  const git = { documents: 'git' as const, media: 'git' as const }

  it('does nothing with an item kept local', () => {
    expect(itemAction('documents', item('n', 'git_only'), {}, {}, true)).toBeNull()
  })

  it('writes what is new or changed in git', () => {
    expect(itemAction('documents', item('n', 'git_only'), git, {}, false)).toBe('write')
    expect(itemAction('documents', item('c', 'changed'), git, {}, false)).toBe('write')
    expect(itemAction('documents', item('u', 'unchanged'), git, {}, true)).toBeNull()
  })

  it('removes a local-only item only when pruning', () => {
    expect(itemAction('documents', item('m', 'local_only'), git, {}, false)).toBeNull()
    expect(itemAction('documents', item('m', 'local_only'), git, {}, true)).toBe('delete')
  })

  it('never removes media', () => {
    expect(itemAction('media', item('m', 'local_only'), git, {}, true)).toBeNull()
  })
})

describe('restoreSummary', () => {
  it('counts what applying would write and remove', () => {
    expect(restoreSummary(PREVIEW, {}, {}, false)).toEqual({ writes: 0, deletes: 0 })
    expect(restoreSummary(PREVIEW, { documents: 'git' }, {}, false)).toEqual({ writes: 2, deletes: 0 })
    expect(restoreSummary(PREVIEW, { documents: 'git', media: 'git' }, {}, true)).toEqual({ writes: 3, deletes: 1 })
    expect(restoreSummary(PREVIEW, { documents: 'git' }, { documents: { edited: 'local' } }, false))
      .toEqual({ writes: 1, deletes: 0 })
  })
})

describe('allFromGit', () => {
  it('sets every category the backup holds to git, and only those', () => {
    expect(allFromGit(PREVIEW)).toEqual({ documents: 'git', media: 'git', settings: 'git' })
  })
})

describe('hasDifferences', () => {
  it('is false for a category whose items are all unchanged, or that is absent', () => {
    expect(hasDifferences(PREVIEW, 'documents')).toBe(true)
    expect(hasDifferences(PREVIEW, 'settings')).toBe(false)
    expect(hasDifferences(PREVIEW, 'history')).toBe(false)
  })
})
