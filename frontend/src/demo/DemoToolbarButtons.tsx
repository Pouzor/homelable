import { Cable, GitBranch } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { showDemoNotice } from './store'

const className = 'gap-1.5 text-muted-foreground hover:text-foreground cursor-pointer hover:bg-secondary'

/** Toolbar buttons a real installation only shows once their backend feature has something to say. */
export function DemoToolbarButtons({ isRack }: { isRack: boolean }) {
  return (
    <>
      {!isRack && (
        <Button size="sm" variant="ghost" className={className} onClick={() => showDemoNotice('link-review')}>
          <Cable size={14} /> Link review
        </Button>
      )}
      <Button size="sm" variant="ghost" className={className} onClick={() => showDemoNotice('git-sync')}>
        <GitBranch size={14} /> Sync
      </Button>
    </>
  )
}
