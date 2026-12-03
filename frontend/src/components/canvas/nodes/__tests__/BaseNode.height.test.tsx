/**
 * A stored height is a minimum (#630).
 *
 * The card keeps a manual height while its content fits, grows just enough
 * when the content overflows, and never shrinks. jsdom has no layout, so the
 * card and content heights are stubbed per element.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render } from '@testing-library/react'
import { ReactFlowProvider } from '@xyflow/react'
import { Server } from 'lucide-react'
import { BaseNode } from '../BaseNode'
import type { NodeData } from '@/types'

const growNodeHeight = vi.fn()

vi.mock('@/stores/canvasStore', async () => {
  const actual = await vi.importActual<typeof import('@/stores/canvasStore')>('@/stores/canvasStore')
  return {
    ...actual,
    useCanvasStore: (selector: (s: Record<string, unknown>) => unknown) =>
      selector({ hideIp: false, serviceStatuses: {}, growNodeHeight }),
  }
})

// Layout stubs: the card (rounded-lg root) reports `cardClient` inside a 1px
// border on each side; the content wrapper (shrink-0) reports `contentHeight`.
let cardClient = 0
let contentHeight = 0
const isCard = (el: HTMLElement) => el.classList.contains('rounded-lg')
const isContent = (el: HTMLElement) => el.classList.contains('shrink-0') && el.classList.contains('flex-col')
const originals = {
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!,
  clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!,
}

beforeEach(() => {
  growNodeHeight.mockClear()
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (isCard(this)) return cardClient + 2
      if (isContent(this)) return contentHeight
      return 0
    },
  })
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return isCard(this) ? cardClient : 0 },
  })
})

afterEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originals.offsetHeight)
  Object.defineProperty(Element.prototype, 'clientHeight', originals.clientHeight)
})

function renderNode(height: number | undefined) {
  const data: NodeData = {
    label: 'App', type: 'docker_container', status: 'online',
    properties: [{ key: 'Port', value: '8080', icon: null, visible: true }],
  }
  return render(
    <ReactFlowProvider>
      <BaseNode
        {...({ id: 'n1', data, selected: false, icon: Server, height } as React.ComponentProps<typeof BaseNode>)}
      />
    </ReactFlowProvider>,
  )
}

describe('BaseNode stored height', () => {
  it('keeps a manual height that still fits its content', () => {
    cardClient = 298
    contentHeight = 120
    renderNode(300)
    expect(growNodeHeight).not.toHaveBeenCalled()
  })

  it('grows the height just enough when the content overflows', () => {
    cardClient = 98
    contentHeight = 130
    renderNode(100)
    expect(growNodeHeight).toHaveBeenCalledWith('n1', 132)
  })

  // Before React Flow's first measure the node has no height at all, so there
  // is nothing to compare the content against. This is NOT what keeps an
  // auto-sized node auto-sized: once measured, React Flow passes its measured
  // height here too, and the store's growNodeHeight skips any node without a
  // stored height (covered in canvasStore sizing.test.ts).
  it('skips the measurement while the node has no height yet', () => {
    cardClient = 0
    contentHeight = 130
    renderNode(undefined)
    expect(growNodeHeight).not.toHaveBeenCalled()
  })
})
