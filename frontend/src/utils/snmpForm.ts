/** The SNMP import form: what is typed, and how it becomes a request. */
import type { SnmpCredentials, SnmpImportModes, SnmpImportResult } from '@/api/client'

export type AuthProtocol = NonNullable<SnmpCredentials['v3_auth_protocol']>
export type PrivProtocol = NonNullable<SnmpCredentials['v3_priv_protocol']>

export const AUTH_PROTOCOLS: AuthProtocol[] = ['SHA256', 'SHA512', 'SHA384', 'SHA224', 'SHA', 'MD5']
export const PRIV_PROTOCOLS: PrivProtocol[] = ['AES', 'AES256', 'AES192', 'DES', '3DES', 'none']

/** The SNMP import form, as typed. */
export interface SnmpForm {
  targets: string
  port: string
  version: '2c' | '3'
  community: string
  v3_user: string
  v3_auth_protocol: AuthProtocol
  v3_auth_key: string
  v3_priv_protocol: PrivProtocol
  v3_priv_key: string
  endpoint_links: boolean
  unknown_endpoints: boolean
  /** As typed; clamped by buildModes. */
  max_macs: string
}

export const DEFAULT_FORM: SnmpForm = {
  targets: '',
  port: '161',
  version: '2c',
  community: '',
  v3_user: '',
  v3_auth_protocol: 'SHA256',
  v3_auth_key: '',
  v3_priv_protocol: 'AES',
  v3_priv_key: '',
  endpoint_links: true,
  unknown_endpoints: false,
  max_macs: '1',
}

/** One host per line, or separated by commas / spaces. */
export function parseTargets(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean))]
}

/** The typed credential, or undefined to lean on the server's. */
export function buildCredentials(form: SnmpForm): SnmpCredentials | undefined {
  if (form.version === '2c') {
    return form.community ? { version: '2c', community: form.community } : undefined
  }
  if (!form.v3_user.trim()) return undefined
  return {
    version: '3',
    v3_user: form.v3_user.trim(),
    v3_auth_protocol: form.v3_auth_protocol,
    v3_auth_key: form.v3_auth_key || undefined,
    v3_priv_protocol: form.v3_priv_protocol,
    v3_priv_key: form.v3_priv_protocol === 'none' ? undefined : form.v3_priv_key || undefined,
  }
}

export const MAX_MACS_LIMIT = 64

/** The shared-port limit as the server accepts it (1–64); anything else is 1. */
export function clampMaxMacs(value: unknown): number {
  const typed = Math.trunc(Number(value))
  return Number.isFinite(typed) ? Math.min(MAX_MACS_LIMIT, Math.max(1, typed)) : 1
}

/** The import modes; the MAC limit is clamped to what the server accepts. */
export function buildModes(form: SnmpForm): SnmpImportModes {
  return {
    endpoint_links: form.endpoint_links,
    unknown_endpoints: form.endpoint_links && form.unknown_endpoints,
    edge_port_max_macs: clampMaxMacs(form.max_macs),
  }
}

/** The toast after a Re-sync now. */
export function syncSummary(r: SnmpImportResult): string {
  const down = r.targets.filter((t) => !t.ok).length
  const parts = [`${r.device_count} device(s)`, `${r.link_count} link(s)`]
  if (r.endpoint_count) parts.push(`${r.endpoint_count} host(s) by MAC`)
  return `SNMP sync done — ${parts.join(', ')}${down ? ` — ${down} target(s) did not answer` : ''}`
}
