import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const { securityWarnings } = vi.hoisted(() => ({ securityWarnings: vi.fn() }))
vi.mock('@/api/client', () => ({ authApi: { securityWarnings } }))

import { DISMISS_KEY, SecurityWarningBanner } from '../SecurityWarningBanner'

function answer(warnings: string[]) {
  securityWarnings.mockResolvedValue({ data: { warnings } })
}

beforeEach(() => {
  vi.clearAllMocks()
  sessionStorage.clear()
})

describe('SecurityWarningBanner', () => {
  it('renders nothing when the backend reports no warning', async () => {
    answer([])
    const { container } = render(<SecurityWarningBanner />)
    await waitFor(() => expect(securityWarnings).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it('lists every reported default credential', async () => {
    answer(['default_admin_password', 'weak_secret_key', 'default_mcp_service_key'])
    render(<SecurityWarningBanner />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Security warning')
    expect(screen.getByText(/admin password is still the default/)).toBeInTheDocument()
    expect(screen.getByText(/SECRET_KEY is the example value/)).toBeInTheDocument()
    expect(screen.getByText(/MCP_SERVICE_KEY is still the example value/)).toBeInTheDocument()
  })

  it('ignores a warning code it does not know', async () => {
    answer(['something_new'])
    const { container } = render(<SecurityWarningBanner />)
    await waitFor(() => expect(securityWarnings).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it('closes, and stays closed for the same warnings in this session', async () => {
    answer(['default_admin_password'])
    const { unmount } = render(<SecurityWarningBanner />)
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss security warning' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(sessionStorage.getItem(DISMISS_KEY)).toBe('default_admin_password')
    unmount()

    const { container } = render(<SecurityWarningBanner />)
    await waitFor(() => expect(securityWarnings).toHaveBeenCalledTimes(2))
    expect(container).toBeEmptyDOMElement()
  })

  it('shows again when the set of warnings changes', async () => {
    sessionStorage.setItem(DISMISS_KEY, 'default_admin_password')
    answer(['default_admin_password', 'weak_secret_key'])
    render(<SecurityWarningBanner />)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })

  it('renders nothing when the request fails', async () => {
    securityWarnings.mockRejectedValue(new Error('404'))
    const { container } = render(<SecurityWarningBanner />)
    await waitFor(() => expect(securityWarnings).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })
})
