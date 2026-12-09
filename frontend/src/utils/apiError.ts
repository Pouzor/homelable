/**
 * The message to show for a failed API call: the backend's string `detail`
 * (FastAPI's `{"detail": "..."}`) first, since axios' own message ("Request
 * failed with status code 502") hides the reason; else the error's message;
 * else `fallback`. A structured (object) `detail` is left to the callers that
 * know its shape.
 */
export function apiErrorDetail(err: unknown, fallback: string): string {
  const detail = (err as { response?: { data?: { detail?: unknown } } } | null)?.response?.data?.detail
  if (typeof detail === 'string' && detail.trim()) return detail
  if (err instanceof Error && err.message) return err.message
  return fallback
}
