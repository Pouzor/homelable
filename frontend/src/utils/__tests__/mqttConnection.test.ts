import { describe, it, expect } from 'vitest'
import { DEFAULT_MQTT, mqttPayload, withTls } from '../mqttConnection'

describe('withTls', () => {
  it('swaps the default port with TLS while the user has not typed one', () => {
    const on = withTls(DEFAULT_MQTT, true)
    expect(on.port).toBe('8883')
    expect(withTls(on, false).port).toBe('1883')
  })

  it('keeps a port the user typed', () => {
    const typed = { ...DEFAULT_MQTT, port: '1884', portUserEdited: true }
    expect(withTls(typed, true).port).toBe('1884')
  })

  it('drops "skip cert verify" when TLS goes off, and keeps it while TLS stays on', () => {
    const insecure = { ...withTls(DEFAULT_MQTT, true), tlsInsecure: true }
    expect(withTls(insecure, true).tlsInsecure).toBe(true)
    expect(withTls(insecure, false).tlsInsecure).toBe(false)
  })
})

describe('mqttPayload', () => {
  it('trims the host and username, and leaves blank credentials to the server env', () => {
    expect(mqttPayload({ ...DEFAULT_MQTT, host: ' 10.0.0.2 ', username: '  ' })).toEqual({
      mqtt_host: '10.0.0.2',
      mqtt_port: 1883,
      mqtt_username: undefined,
      mqtt_password: undefined,
      mqtt_tls: false,
      mqtt_tls_insecure: false,
    })
  })

  it('sends the password untrimmed', () => {
    expect(mqttPayload({ ...DEFAULT_MQTT, password: ' s3cret ' }).mqtt_password).toBe(' s3cret ')
  })

  it('falls back to the scheme default port when the field is cleared', () => {
    expect(mqttPayload({ ...DEFAULT_MQTT, port: '' }).mqtt_port).toBe(1883)
    expect(mqttPayload({ ...DEFAULT_MQTT, port: '', tls: true }).mqtt_port).toBe(8883)
  })
})
