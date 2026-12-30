import { useCallback, useLayoutEffect, useRef } from "react";

/** False after the calling component has left the screen. Ask it before a late reply changes the address, or it moves a reader who has gone on. */
export function useMounted(): () => boolean {
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return useCallback(() => mounted.current, []);
}
