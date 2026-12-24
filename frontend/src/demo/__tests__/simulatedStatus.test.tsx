import { beforeEach, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { useCanvasStore } from '@/stores/canvasStore'
import { makeNode } from '@/test/factories'
import { DemoLayer } from '../DemoLayer'
import { FLAPPING_DEVICE_ID } from '../inventory'
import { demoNetworkCanvas } from '../seed'
import { simulateStatusTick } from '../useSimulatedStatus'

const byDevice = (id: string) => useCanvasStore.getState().nodes.find((n) => n.data.device_id === id)!

beforeEach(() => {
  const { nodes, edges } = demoNetworkCanvas()
  useCanvasStore.getState().loadCanvas([...nodes, makeNode('visitor')], edges)
})

it('takes one device down, then back up', () => {
  simulateStatusTick(0)
  expect(byDevice(FLAPPING_DEVICE_ID).data.status).toBe('offline')
  simulateStatusTick(2)
  expect(byDevice(FLAPPING_DEVICE_ID).data.status).toBe('online')
})

it('checks every online device within four ticks, not the visitor’s, and leaves the canvas saved', () => {
  const visitor = useCanvasStore.getState().nodes.find((n) => n.id === 'visitor')
  for (let t = 0; t < 4; t++) simulateStatusTick(t)
  expect(byDevice('demo-nas').data.response_time_ms).toBeGreaterThan(0)
  expect(useCanvasStore.getState().nodes.find((n) => n.id === 'visitor')).toBe(visitor)
  expect(useCanvasStore.getState().hasUnsavedChanges).toBe(false)
})

it('frames the canvas again when a page opened in the background is first shown', () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  useCanvasStore.setState({ fitViewPending: false })
  const { unmount } = render(<DemoLayer />)
  hidden.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  expect(useCanvasStore.getState().fitViewPending).toBe(true)
  unmount()
  hidden.mockRestore()
})
