import { ExternalLink, Server } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DEMO_LINKS, getDemoFeature } from './features'
import { useDemoNoticeStore } from './store'

const linkBase = 'inline-flex items-center justify-center rounded-md px-3 py-1.5 text-xs font-medium transition-colors'

/** What a feature does, and why the demo cannot run it. */
export function DemoNoticeModal() {
  const key = useDemoNoticeStore((s) => s.feature)
  const close = useDemoNoticeStore((s) => s.close)
  if (!key) return null
  const feature = getDemoFeature(key)

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="bg-popover border-border sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-foreground">{feature.title}</DialogTitle>
          <DialogDescription>{feature.description}</DialogDescription>
        </DialogHeader>
        <div className="flex items-start gap-2 rounded-md border border-primary/30 bg-primary/10 p-3 text-xs text-foreground">
          <Server size={14} className="mt-0.5 shrink-0 text-primary" />
          <p>
            Not available in the live demo: it needs Homelable installed on your own network. It is free and open source.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <a href={DEMO_LINKS.install} target="_blank" rel="noopener noreferrer" className={`${linkBase} bg-primary text-primary-foreground hover:bg-primary/90`}>
            Install Homelable
          </a>
          <a href={DEMO_LINKS.homeAssistant} target="_blank" rel="noopener noreferrer" className={`${linkBase} border border-border text-foreground hover:bg-secondary`}>
            Home Assistant
          </a>
          <a href={feature.docsHref} target="_blank" rel="noopener noreferrer" className="ml-auto inline-flex items-center gap-1 text-xs text-primary hover:underline">
            Learn more <ExternalLink size={11} />
          </a>
        </div>
      </DialogContent>
    </Dialog>
  )
}
