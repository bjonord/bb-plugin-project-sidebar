import { useCallback, useEffect, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ReviewsState, rpcContract, SidebarState } from "../server";

export const STATE_CHANGED = "state-changed";

export function useSidebarState() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<SidebarState | null>(null);
  const refetch = useCallback(() => {
    rpc.call("state_get", null).then(setState, () => undefined);
  }, [rpc]);
  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime(STATE_CHANGED, refetch);
  return { rpc, state, setState };
}

/** Re-renders at `intervalMs`, and once more exactly at `nextAt` when given. */
export function useNow(intervalMs: number, nextAt: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  useEffect(() => {
    if (nextAt === null) return;
    const delay = Math.max(0, nextAt - Date.now()) + 50;
    if (delay > 2 ** 31 - 1) return;
    const id = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(id);
  }, [nextAt]);
  return now;
}

export const REVIEWS_CHANGED = "reviews-changed";

export function useReviews() {
  const rpc = useRpc<typeof rpcContract>();
  const [reviews, setReviews] = useState<ReviewsState | null>(null);
  const refetch = useCallback(() => {
    rpc.call("reviews_get", null).then(setReviews, () => undefined);
  }, [rpc]);
  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime(REVIEWS_CHANGED, refetch);
  return reviews;
}
