import { describe, it, expect } from 'vitest'
import { apiErrorDetail } from '../apiError'

function axiosError(status: number, data: unknown): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, data },
  })
}

describe('apiErrorDetail', () => {
  it("prefers the backend's detail over axios' status message", () => {
    const err = axiosError(502, { detail: 'Authorization failed: bad secret (error -44106)' })
    expect(apiErrorDetail(err, 'fallback')).toBe('Authorization failed: bad secret (error -44106)')
  })

  it.each([
    ['a blank detail', axiosError(500, { detail: '  ' })],
    ['a structured detail', axiosError(409, { detail: { code: 'dup' } })],
    ['no body', axiosError(502, undefined)],
  ])("uses the error's own message on %s", (_label, err) => {
    expect(apiErrorDetail(err, 'fallback')).toBe(err.message)
  })

  it.each([
    ['null', null],
    ['a string', 'oops'],
    ['an Error without a message', new Error('')],
  ])('falls back on %s', (_label, err) => {
    expect(apiErrorDetail(err, 'fallback')).toBe('fallback')
  })
})
