import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { IMPORTERS } from '@/utils/importers'
import { DemoInlineNote } from '../DemoInlineNote'
import { DemoNoticeModal } from '../DemoNoticeModal'
import { DEMO_LINKS, getDemoFeature } from '../features'
import { showDemoNotice, useDemoNoticeStore } from '../store'

afterEach(() => {
  cleanup()
  useDemoNoticeStore.getState().close()
})

it.each(IMPORTERS.map((i) => [i.key, i] as const))('explains the %s import', (key, importer) => {
  const feature = getDemoFeature(`import-${key}`)
  expect(feature.title).toBe(`Import from ${importer.product}`)
  expect(feature.description).toBe(importer.tile.description)
  expect(feature.docsHref).toMatch(/^https:\/\/github\.com\/Pouzor\/homelable\//)
})

describe('DemoNoticeModal', () => {
  it('renders nothing until a feature is asked for', () => {
    render(<DemoNoticeModal />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('says what the feature does, that it needs an installation, and how to get one', () => {
    render(<DemoNoticeModal />)
    act(() => showDemoNotice('scan'))
    expect(screen.getByText('Network scan')).toBeInTheDocument()
    expect(screen.getByText(getDemoFeature('scan').description)).toBeInTheDocument()
    expect(screen.getByText(/Not available in the live demo/)).toBeInTheDocument()
    expect(screen.getByText('Install Homelable')).toHaveAttribute('href', DEMO_LINKS.install)
    act(() => useDemoNoticeStore.getState().close())
    expect(screen.queryByText('Network scan')).not.toBeInTheDocument()
  })
})

it('DemoInlineNote lists every feature it is given', () => {
  render(<DemoInlineNote features={['git-sync', 'auto-sync']} />)
  expect(screen.getByText('Git sync')).toBeInTheDocument()
  expect(screen.getByText('Automatic imports')).toBeInTheDocument()
})
