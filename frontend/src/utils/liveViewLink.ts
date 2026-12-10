import { liveviewApi } from '@/api/client'
import { withBase } from '@/utils/basePath'
import { toast } from 'sonner'

/**
 * Open the read-only view of `designId` in a new tab. Standalone reads
 * localStorage, so it needs no key; otherwise the configured LIVEVIEW_KEY is
 * fetched (authenticated) and put in the link.
 */
export async function openLiveView(designId: string | null, standalone: boolean): Promise<void> {
  const open = (path: string) => window.open(withBase(path), '_blank', 'noopener,noreferrer')
  if (standalone) {
    open(designId ? `view?design=${encodeURIComponent(designId)}` : 'view')
    return
  }
  try {
    const res = await liveviewApi.getConfig()
    if (!res.data.enabled || !res.data.key) {
      toast.error('Live view is disabled — set LIVEVIEW_KEY in the backend .env')
      return
    }
    const params = new URLSearchParams({ key: res.data.key })
    if (designId) params.set('design', designId)
    open(`view?${params.toString()}`)
  } catch {
    toast.error('Failed to open live view')
  }
}
