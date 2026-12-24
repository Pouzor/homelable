import { RotateCcw } from 'lucide-react'
import { DEMO_LINKS } from './features'
import { resetDemo } from './seed'

export function DemoBanner() {
  const handleReset = () => {
    if (!window.confirm('Reset the demo? Your changes will be lost.')) return
    resetDemo()
    window.location.assign(window.location.pathname)
  }

  return (
    <div role="note" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-primary/30 bg-primary/10 px-4 py-1.5 text-xs text-foreground">
      <span className="font-semibold text-primary">Live demo</span>
      <span className="text-muted-foreground">Fictional homelab. What you save stays in this browser.</span>
      <div className="ml-auto flex items-center gap-3">
        <button type="button" onClick={handleReset} className="inline-flex cursor-pointer items-center gap-1 text-muted-foreground hover:text-foreground">
          <RotateCcw size={12} /> Reset
        </button>
        <a href={DEMO_LINKS.install} target="_blank" rel="noopener noreferrer" className="font-medium text-primary hover:underline">
          Install Homelable
        </a>
      </div>
    </div>
  )
}
