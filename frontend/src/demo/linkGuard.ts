import { showDemoNotice } from './store'

const PRIVATE_V4 = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/
const LOCAL_SUFFIX = /\.(lan|local|home|internal|localdomain|home\.arpa)$/

/** Does this URL point at a machine on the visitor's own network? */
export function isLanUrl(href: string, origin: string = window.location.origin): boolean {
  let url: URL
  try {
    url = new URL(href, origin)
  } catch {
    return false
  }
  if (!/^https?:$/.test(url.protocol) || url.origin === origin) return false
  const host = url.hostname.toLowerCase()
  if (host.startsWith('[')) return /^\[(::1\]|f[cd]|fe[89ab])/.test(host)
  return PRIVATE_V4.test(host) || LOCAL_SUFFIX.test(host) || !host.includes('.')
}

/**
 * The demo's addresses are fictional, but on the visitor's network they may be
 * real machines: a click on one explains the feature instead of opening it.
 * Capture phase, so it runs before any handler of the link itself.
 */
export function installLinkGuard(): () => void {
  const onClick = (event: MouseEvent) => {
    const link = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null
    if (!link || !isLanUrl(link.href)) return
    event.preventDefault()
    event.stopPropagation()
    showDemoNotice('open-device')
  }
  document.addEventListener('click', onClick, true)
  // Middle click opens a tab too, and only fires `auxclick`.
  document.addEventListener('auxclick', onClick, true)
  return () => {
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('auxclick', onClick, true)
  }
}
