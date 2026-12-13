import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { LegendModal } from '../LegendModal'
import type { CanvasTypes } from '@/utils/legend'
import type { LegendConfig } from '@/types'

const TYPES: CanvasTypes = { nodeTypes: ['router', 'server'], edgeTypes: ['ethernet', 'wifi'] }

function setup(initial: LegendConfig = {}) {
  const onSubmit = vi.fn()
  const onClose = vi.fn()
  const onDelete = vi.fn()
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  render(
    <LegendModal open onClose={onClose} onSubmit={onSubmit} onDelete={onDelete} initial={initial} types={TYPES} title="Edit Legend" />,
  )
  const save = async () => {
    await user.click(screen.getByRole('button', { name: 'Save' }))
    return onSubmit.mock.calls[0][0] as LegendConfig
  }
  return { user, onSubmit, onClose, onDelete, save }
}

const rowKeys = (column: number) =>
  Array.from(screen.getByTestId(`legend-modal-column-${column}`).querySelectorAll('[data-testid^="legend-modal-row-"]'))
    .map((el) => el.getAttribute('data-testid')!.replace('legend-modal-row-', ''))

describe('LegendModal', () => {
  it('lists the canvas types and saves with the default title', async () => {
    const { save, onClose } = setup()
    expect(rowKeys(0)).toEqual(['node:router', 'node:server', 'edge:ethernet', 'edge:wifi'])
    const config = await save()
    expect(config.title).toBe('Legend')
    expect(onClose).toHaveBeenCalled()
  })

  it('saves a trimmed title', async () => {
    const { user, save } = setup()
    const title = screen.getByLabelText('Title')
    await user.clear(title)
    await user.type(title, '  Key  ')
    expect((await save()).title).toBe('Key')
  })

  it('splits rows across the chosen number of columns', async () => {
    const { user, save } = setup()
    await user.click(screen.getByLabelText('Legend columns'))
    await user.click(await screen.findByRole('option', { name: '2' }))
    expect(rowKeys(0)).toEqual(['node:router', 'node:server'])
    expect(rowKeys(1)).toEqual(['edge:ethernet', 'edge:wifi'])
    expect((await save()).columns).toBe(2)
  })

  it('moves rows up, down and across columns', async () => {
    const { user, save } = setup({ columns: 2 })
    await user.click(screen.getByLabelText('Move Wi-Fi up'))
    expect(rowKeys(1)).toEqual(['edge:wifi', 'edge:ethernet'])
    await user.click(screen.getByLabelText('Move Router down'))
    expect(rowKeys(0)).toEqual(['node:server', 'node:router'])
    await user.click(screen.getByLabelText('Move Router right'))
    expect(rowKeys(1)).toEqual(['edge:wifi', 'node:router', 'edge:ethernet'])
    await user.click(screen.getByLabelText('Move Wi-Fi left'))
    expect(rowKeys(0)).toEqual(['edge:wifi', 'node:server'])
    expect((await save()).layout).toEqual([['edge:wifi', 'node:server'], ['node:router', 'edge:ethernet']])
  })

  it('disables moves that would leave the legend', () => {
    setup({ columns: 2 })
    expect((screen.getByLabelText('Move Router up') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByLabelText('Move Router left') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByLabelText('Move Wi-Fi down') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByLabelText('Move Wi-Fi right') as HTMLButtonElement).disabled).toBe(true)
  })

  it('hides the left/right moves with a single column', () => {
    setup()
    expect(screen.queryByLabelText('Move Router right')).toBeNull()
  })

  it('removes a row', async () => {
    const { user, save } = setup()
    await user.click(screen.getByLabelText('Remove Wi-Fi'))
    expect(rowKeys(0)).not.toContain('edge:wifi')
    expect((await save()).entries).toEqual([{ kind: 'edge', type: 'wifi', hidden: true }])
  })

  it('relabels a row', async () => {
    const { user, save } = setup()
    await user.type(screen.getByLabelText('Label of Server'), 'Hypervisors')
    expect((await save()).entries).toEqual([{ kind: 'node', type: 'server', label: 'Hypervisors' }])
  })

  it('adds a node type the canvas does not use', async () => {
    const { user, save } = setup()
    await user.click(screen.getByLabelText('+ Node type'))
    await user.click(await screen.findByRole('option', { name: 'NAS' }))
    expect(rowKeys(0)).toContain('node:nas')
    expect(within(screen.getByTestId('legend-modal-row-node:nas')).getByText('not on canvas')).toBeDefined()
    expect((await save()).entries).toEqual([{ kind: 'node', type: 'nas', pinned: true }])
  })

  it('does not offer a type already listed', async () => {
    const { user } = setup()
    await user.click(screen.getByLabelText('+ Link type'))
    expect(await screen.findByRole('option', { name: 'Fibre' })).toBeDefined()
    expect(screen.queryByRole('option', { name: 'Wi-Fi' })).toBeNull()
  })

  it('changes the type of a row', async () => {
    const { user, save } = setup()
    await user.click(screen.getByLabelText('Type of Wi-Fi'))
    await user.click(await screen.findByRole('option', { name: 'Fibre' }))
    expect(rowKeys(0)).toEqual(['node:router', 'node:server', 'edge:ethernet', 'edge:fibre'])
    const entries = (await save()).entries
    expect(entries).toContainEqual({ kind: 'edge', type: 'wifi', hidden: true })
    expect(entries).toContainEqual({ kind: 'edge', type: 'fibre', pinned: true })
  })

  it('stops listing the canvas types when auto is off', async () => {
    const { user, save } = setup({ entries: [{ kind: 'node', type: 'nas', pinned: true }] })
    await user.click(screen.getByLabelText(/automatically/))
    expect(rowKeys(0)).toEqual(['node:nas'])
    expect((await save()).auto).toBe(false)
  })

  it('resets every row edit', async () => {
    const { user, save } = setup({
      title: 'Key',
      columns: 2,
      entries: [{ kind: 'edge', type: 'wifi', hidden: true }],
      layout: [['edge:ethernet'], ['node:router']],
    })
    await user.click(screen.getByRole('button', { name: /reset rows/i }))
    expect(rowKeys(0)).toEqual(['node:router', 'node:server'])
    expect(await save()).toEqual({ title: 'Key', columns: 2 })
  })

  it('previews every change live, before saving', async () => {
    const { user, onSubmit } = setup()
    const preview = screen.getByTestId('legend-preview')
    expect(within(preview).getByText('Legend')).toBeDefined()

    const title = screen.getByLabelText('Title')
    await user.clear(title)
    await user.type(title, 'Key')
    await user.type(screen.getByLabelText('Label of Server'), 'Hypervisors')
    await user.click(screen.getByLabelText('Remove Wi-Fi'))

    expect(within(preview).getByText('Key')).toBeDefined()
    expect(within(preview).getByText('Hypervisors')).toBeDefined()
    expect(within(preview).queryByText('Wi-Fi')).toBeNull()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('previews the column count', async () => {
    const { user } = setup()
    await user.click(screen.getByLabelText('Legend columns'))
    await user.click(await screen.findByRole('option', { name: '2' }))
    expect(screen.getByTestId('legend-preview-column-1')).toBeDefined()
  })

  it('previews a legend that fits the column at full size', () => {
    render(<LegendModal open onClose={vi.fn()} onSubmit={vi.fn()} types={TYPES} size={{ width: 240, height: 200 }} />)
    const drawing = screen.getAllByTestId('legend-preview-node').at(-1)!.parentElement!
    expect(drawing.style.transform).toBe('scale(1)')
    expect(screen.getByTestId('legend-preview-frame').style.width).toBe('240px')
  })

  it('shrinks a legend wider than the column, and caps its height', () => {
    render(<LegendModal open onClose={vi.fn()} onSubmit={vi.fn()} types={TYPES} size={{ width: 520, height: 2000 }} />)
    const drawing = screen.getAllByTestId('legend-preview-node').at(-1)!.parentElement!
    expect(drawing.style.width).toBe('520px')
    expect(drawing.style.height).toBe('520px')
    expect(drawing.style.transform).toBe('scale(0.5)')
    const frame = screen.getByTestId('legend-preview-frame')
    expect(frame.style.width).toBe('260px')
    expect(frame.style.height).toBe('260px')
  })

  it('reorders rows by dragging them in the preview', async () => {
    const { save } = setup()
    const dt = () => ({ setData: () => {}, getData: () => '', effectAllowed: '', dropEffect: '' })
    const wifi = screen.getByTestId('legend-preview-row-edge:wifi')
    const router = screen.getByTestId('legend-preview-row-node:router')
    fireEvent.dragStart(wifi, { dataTransfer: dt() })
    fireEvent.dragOver(router, { dataTransfer: dt(), clientY: 0 })
    fireEvent.drop(router, { dataTransfer: dt() })

    expect(rowKeys(0)).toEqual(['edge:wifi', 'node:router', 'node:server', 'edge:ethernet'])
    expect((await save()).layout).toEqual([['edge:wifi', 'node:router', 'node:server', 'edge:ethernet']])
  })

  it('deletes the legend', async () => {
    const { user, onDelete, onSubmit } = setup()
    await user.click(screen.getByRole('button', { name: /delete/i }))
    expect(onDelete).toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
  })
})
