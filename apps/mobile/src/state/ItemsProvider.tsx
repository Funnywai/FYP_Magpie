import type { SavedItem } from '@magpie/shared';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useAuth } from '../auth/AuthProvider';
import { listItems } from '../lib/api';
import type { Item } from '../mocks/items';
import { mergeTrackedItem, reconcileListItems } from './item-mapper';
import { createLatestRequestGate } from './latest-request';

/** Which UI state the demo screens should currently show (reviewable from Settings). */
export type DemoState = 'ready' | 'loading' | 'empty' | 'error';

type ItemsApi = {
  items: Item[];
  loading: boolean;
  error: boolean;
  hasLoaded: boolean;
  hasMore: boolean;
  demo: DemoState;
  setDemo: (next: DemoState) => void;
  /** Resolves true only when this request's result became the current list. */
  reload: () => Promise<boolean>;
  applyTrackedItem: (saved: SavedItem) => void;
  /** Drops a deleted item from the list and from the tracker snapshots. */
  removeItem: (id: string) => void;
  react: (id: string, reaction: 'like' | 'dislike') => void;
  toggleSave: (id: string) => void;
};

const ItemsContext = createContext<ItemsApi | null>(null);

export function ItemsProvider({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [demo, setDemo] = useState<DemoState>('ready');
  const requestGate = useRef(createLatestRequestGate()).current;
  const controllerRef = useRef<AbortController | null>(null);
  // A tracker snapshot can arrive before the item enters page one; keep it for
  // the next list merge even though the visible list does not insert it.
  const trackedSnapshotsRef = useRef(new Map<string, SavedItem>());

  // The single list writer: every load is owned here, and a newer request or an
  // unmount cancels the previous one so a late response can never win.
  const reload = useCallback(async (): Promise<boolean> => {
    const id = requestGate.begin();
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    if (status !== 'signedIn') {
      trackedSnapshotsRef.current.clear();
      setItems([]);
      setError(false);
      setLoading(false);
      setHasLoaded(false);
      setHasMore(false);
      return false;
    }

    setLoading(true);
    setError(false);
    try {
      const response = await listItems(controller.signal);
      if (!requestGate.isCurrent(id) || controller.signal.aborted) return false;
      setItems((current) => reconcileListItems(current, response.items, trackedSnapshotsRef.current));
      setHasLoaded(true);
      setHasMore(response.hasMore);
      return true;
    } catch {
      if (!requestGate.isCurrent(id) || controller.signal.aborted) return false;
      // Keep the last successful rows and paging flag: the banner explains they are stale.
      setError(true);
      return false;
    } finally {
      if (requestGate.isCurrent(id) && !controller.signal.aborted) setLoading(false);
    }
  }, [requestGate, status]);

  // Fetch on sign-in and clear on sign-out; `status` is the only trigger.
  useEffect(() => {
    void reload();
    return () => {
      requestGate.invalidate();
      controllerRef.current?.abort();
    };
  }, [reload, requestGate]);

  // Single immutable update helper keeps every action a one-liner.
  const patch = useCallback((id: string, fn: (item: Item) => Item) => {
    setItems((all) => all.map((it) => (it.id === id ? fn(it) : it)));
  }, []);

  const applyTrackedItem = useCallback((saved: SavedItem) => {
    trackedSnapshotsRef.current.set(saved.id, saved);
    setItems((current) => mergeTrackedItem(current, saved));
  }, []);

  const removeItem = useCallback((id: string) => {
    trackedSnapshotsRef.current.delete(id);
    setItems((current) => current.filter((it) => it.id !== id));
  }, []);

  // Memoised so consumers only re-render when items or the demo state change.
  const api = useMemo<ItemsApi>(
    () => ({
      items,
      loading,
      error,
      hasLoaded,
      hasMore,
      demo,
      setDemo,
      reload,
      applyTrackedItem,
      removeItem,
      // Pressing the active reaction again clears it.
      react: (id, reaction) => patch(id, (it) => ({ ...it, reaction: it.reaction === reaction ? undefined : reaction })),
      toggleSave: (id) => patch(id, (it) => ({ ...it, saved: !it.saved })),
    }),
    [items, loading, error, hasLoaded, hasMore, demo, reload, applyTrackedItem, removeItem, patch],
  );

  return <ItemsContext.Provider value={api}>{children}</ItemsContext.Provider>;
}

export function useItems(): ItemsApi {
  const ctx = useContext(ItemsContext);
  if (!ctx) throw new Error('useItems must be used inside <ItemsProvider>');
  return ctx;
}
