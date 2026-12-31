import { useRef } from "react";
import { useQuery, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query";

/**
 * For a read that repeats by itself. When a read never worked, React Query forgets its error as soon as it tries again,
 * and a screen would switch between "unavailable" and "loading" for as long as the problem lasts.
 */
export function usePolledQuery<T>(options: UseQueryOptions<T>): UseQueryResult<T> {
  const query = useQuery(options), failure = useRef<Error | null>(null);
  if (query.error) failure.current = query.error;
  if (!query.isPending || !query.errorUpdateCount || !failure.current) return query;
  return { ...query, status: "error", error: failure.current, isError: true, isLoadingError: true, isLoading: false, isPending: false };
}
