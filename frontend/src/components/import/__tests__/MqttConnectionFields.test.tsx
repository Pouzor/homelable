import { describe, it, expect, vi } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { MqttConnectionFields } from '../MqttConnectionFields'
import { ImportDestination, type ImportDestinationMode } from '../ImportDestination'
import { DEFAULT_MQTT, type MqttConnection } from '@/utils/mqttConnection'

/** The fields are controlled; this holds their state the way a modal does. */
function Harness({ onChange }: { onChange?: (c: MqttConnection) => void }) {
  const [value, setValue] = useState(DEFAULT_MQTT)
  return (
    <MqttConnectionFields
      value={value}
      onChange={(c) => { setValue(c); onChange?.(c) }}
      accent="#00d4ff"
      options={<label><input type="checkbox" />Import mesh links</label>}
    >
      <input aria-label="Base Topic" />
    </MqttConnectionFields>
  )
}

const portInput = () => screen.getByPlaceholderText('1883') as HTMLInputElement
const tlsBox = () => screen.getByRole('checkbox', { name: /use tls/i })
const insecureBox = () => screen.getByRole('checkbox', { name: /skip cert verify/i })

describe('MqttConnectionFields', () => {
  it("renders the source's own fields and options beside the broker's", () => {
    render(<Harness />)
    expect(screen.getByPlaceholderText('192.168.1.x or mqtt.local')).toBeInTheDocument()
    expect(screen.getByLabelText('Base Topic')).toBeInTheDocument()
    expect(screen.getByLabelText(/import mesh links/i)).toBeInTheDocument()
  })

  it('moves the port to 8883 with TLS, and back', () => {
    render(<Harness />)
    fireEvent.click(tlsBox())
    expect(portInput().value).toBe('8883')
    fireEvent.click(tlsBox())
    expect(portInput().value).toBe('1883')
  })

  it('leaves a typed port alone when TLS is toggled', () => {
    render(<Harness />)
    fireEvent.change(portInput(), { target: { value: '1884' } })
    fireEvent.click(tlsBox())
    expect(portInput().value).toBe('1884')
  })

  it('offers "skip cert verify" only with TLS on', () => {
    render(<Harness />)
    expect(insecureBox()).toBeDisabled()
    fireEvent.click(tlsBox())
    expect(insecureBox()).toBeEnabled()
  })

  it('reports each edit to the parent', () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    fireEvent.change(screen.getByPlaceholderText('mqtt_user'), { target: { value: 'z2m' } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ username: 'z2m' }))
  })
})

describe('ImportDestination', () => {
  function Destination({ onChange }: { onChange: (m: ImportDestinationMode) => void }) {
    const [mode, setMode] = useState<ImportDestinationMode>('pending')
    return <ImportDestination name="test-import-mode" value={mode} onChange={(m) => { setMode(m); onChange(m) }} accent="#e57000" />
  }

  it('starts on the inventory and switches to the canvas', () => {
    const onChange = vi.fn()
    render(<Destination onChange={onChange} />)
    expect(screen.getByRole('radio', { name: 'Device inventory only' })).toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: 'Inventory + canvas' }))
    expect(onChange).toHaveBeenCalledWith('canvas')
    expect(screen.getByRole('radio', { name: 'Inventory + canvas' })).toBeChecked()
  })
})
