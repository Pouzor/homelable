/**
 * Axios adapter of the demo build: there is no backend, so no request may leave
 * the browser. Callers get the same rejection as with an unreachable server.
 */
export function demoAdapter(): Promise<never> {
  return Promise.reject(new Error('The live demo has no backend'))
}
