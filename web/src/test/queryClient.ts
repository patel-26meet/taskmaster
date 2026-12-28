import { QueryClient } from '@tanstack/react-query'

/** A client for one test: no retries, and nothing kept on a timer after the test (an infinite gcTime sets none). */
export function testQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
}
