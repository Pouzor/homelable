import { create } from 'zustand'
import type { DemoFeatureKey } from './features'

interface DemoNoticeState {
  /** Feature being explained; null when the notice is closed. */
  feature: DemoFeatureKey | null
  close: () => void
}

export const useDemoNoticeStore = create<DemoNoticeState>((set) => ({
  feature: null,
  close: () => set({ feature: null }),
}))

/** Explain a feature the demo cannot run. */
export function showDemoNotice(feature: DemoFeatureKey): void {
  useDemoNoticeStore.setState({ feature })
}
