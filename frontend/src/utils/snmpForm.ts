/** The SNMP import form: what is typed, and how it becomes a request. */
import type { SnmpCredentials } from '@/api/client'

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
