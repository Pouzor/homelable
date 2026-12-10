/** The broker half of the Zigbee and Z-Wave import forms. */
export interface MqttConnection {
  host: string
  port: string
  username: string
  password: string
  tls: boolean
  tlsInsecure: boolean
  /** Once the user types a port, toggling TLS stops swapping 1883 ↔ 8883. */
  portUserEdited: boolean
}

export const MQTT_PORT = 1883
export const MQTTS_PORT = 8883

export const DEFAULT_MQTT: MqttConnection = {
  host: '',
  port: String(MQTT_PORT),
  username: '',
  password: '',
  tls: false,
  tlsInsecure: false,
  portUserEdited: false,
}

/** Turn TLS on or off: follow with the default port, and drop "skip cert verify" with TLS. */
export function withTls(c: MqttConnection, tls: boolean): MqttConnection {
  return {
    ...c,
    tls,
    tlsInsecure: tls ? c.tlsInsecure : false,
    port: c.portUserEdited ? c.port : String(tls ? MQTTS_PORT : MQTT_PORT),
  }
}

/** The `mqtt_*` fields every mesh endpoint takes. Blank credentials fall back to the server env. */
export function mqttPayload(c: MqttConnection) {
  return {
    mqtt_host: c.host.trim(),
    mqtt_port: Number(c.port) || (c.tls ? MQTTS_PORT : MQTT_PORT),
    mqtt_username: c.username.trim() || undefined,
    mqtt_password: c.password || undefined,
    mqtt_tls: c.tls,
    mqtt_tls_insecure: c.tlsInsecure,
  }
}
