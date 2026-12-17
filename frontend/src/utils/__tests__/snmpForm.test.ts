import { describe, it, expect } from 'vitest'
import { DEFAULT_FORM, buildCredentials, buildModes, parseTargets } from '../snmpForm'

describe('parseTargets', () => {
  it('splits on lines, commas, semicolons and spaces, and drops repeats', () => {
    expect(parseTargets(' 10.0.0.2\n10.0.0.3, switch.lan;10.0.0.2  \n\n')).toEqual([
      '10.0.0.2', '10.0.0.3', 'switch.lan',
    ])
  })

  it('is empty for blank input', () => {
    expect(parseTargets('  \n ,')).toEqual([])
  })
})

describe('buildCredentials', () => {
  it('sends a v2c community when one is typed', () => {
    expect(buildCredentials({ ...DEFAULT_FORM, community: 'lab' })).toEqual({ version: '2c', community: 'lab' })
  })

  it('leans on the server when nothing is typed', () => {
    expect(buildCredentials(DEFAULT_FORM)).toBeUndefined()
    expect(buildCredentials({ ...DEFAULT_FORM, version: '3', v3_user: '  ' })).toBeUndefined()
  })

  it('sends a full v3 user', () => {
    expect(buildCredentials({
      ...DEFAULT_FORM, version: '3', v3_user: ' lab ', v3_auth_protocol: 'SHA', v3_auth_key: 'a',
      v3_priv_protocol: 'AES256', v3_priv_key: 'p',
    })).toEqual({
      version: '3', v3_user: 'lab', v3_auth_protocol: 'SHA', v3_auth_key: 'a',
      v3_priv_protocol: 'AES256', v3_priv_key: 'p',
    })
  })

  it('omits the privacy password when privacy is off, and blank keys', () => {
    const creds = buildCredentials({
      ...DEFAULT_FORM, version: '3', v3_user: 'lab', v3_priv_protocol: 'none', v3_priv_key: 'left over',
    })
    expect(creds?.v3_priv_key).toBeUndefined()
    expect(creds?.v3_auth_key).toBeUndefined()
  })

  it('ignores a community typed before switching to v3', () => {
    expect(buildCredentials({ ...DEFAULT_FORM, version: '3', community: 'x', v3_user: 'u' })?.community)
      .toBeUndefined()
  })
})

describe('buildModes', () => {
  it('links known hosts on single-MAC ports by default', () => {
    expect(buildModes(DEFAULT_FORM)).toEqual({
      endpoint_links: true, unknown_endpoints: false, edge_port_max_macs: 1,
    })
  })

  it('clamps the MAC limit to 1–64 and falls back to 1 on garbage', () => {
    expect(buildModes({ ...DEFAULT_FORM, max_macs: '0' }).edge_port_max_macs).toBe(1)
    expect(buildModes({ ...DEFAULT_FORM, max_macs: '500' }).edge_port_max_macs).toBe(64)
    expect(buildModes({ ...DEFAULT_FORM, max_macs: '3.7' }).edge_port_max_macs).toBe(3)
    expect(buildModes({ ...DEFAULT_FORM, max_macs: 'abc' }).edge_port_max_macs).toBe(1)
  })

  it('never asks to create hosts when the MAC tables are off', () => {
    expect(buildModes({ ...DEFAULT_FORM, endpoint_links: false, unknown_endpoints: true }).unknown_endpoints)
      .toBe(false)
  })
})
