// TP-Link's cloud-based controllers live under this domain, always behind a
// publicly trusted certificate.
const CLOUD_DOMAIN = 'tplinkcloud.com'

/**
 * True for a controller URL on TP-Link's cloud. Mirrors `is_cloud_controller`
 * on the backend, which forces TLS verification for such a URL anyway: the
 * client secret crosses the internet, so the check is never optional there.
 */
export function isCloudControllerUrl(raw: string): boolean {
  const value = raw.trim()
  if (!value) return false
  try {
    const host = new URL(value.includes('://') ? value : `https://${value}`).hostname.toLowerCase()
    return host === CLOUD_DOMAIN || host.endsWith(`.${CLOUD_DOMAIN}`)
  } catch {
    return false
  }
}
