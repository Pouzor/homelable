/** Rejected by the demo's adapter with the shape axios gives an HTTP error. */
export class DemoApiError extends Error {
  readonly response: { status: number; data: { detail: unknown } }
  constructor(status: number, detail: unknown) {
    super(typeof detail === 'string' ? detail : `HTTP ${status}`)
    this.response = { status, data: { detail } }
  }
}
