import type { Uuid } from '@magpie/shared';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AppState } from 'react-native';

import { useAuth } from '../auth/AuthProvider';
import { getItemDetail } from '../lib/api';
import { CaptureTracker, type CaptureEntry } from './capture-tracker';
import { useItems } from './ItemsProvider';

const EMPTY_ENTRY: CaptureEntry = {
  snapshot: null,
  removed: false,
  tracked: false,
  pending: false,
  failures: 0,
  nextAt: 0,
};

type CaptureTrackerContextValue = {
  trackItem: (itemId: Uuid) => void;
  trackerGet: (itemId: Uuid) => CaptureEntry;
  trackerSubscribe: (itemId: Uuid, listener: () => void) => () => void;
};

const CaptureTrackerContext = createContext<CaptureTrackerContextValue | null>(null);

export function CaptureTrackerProvider({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const { items, reload, applyTrackedItem } = useItems();
  const trackerRef = useRef<CaptureTracker | null>(null);

  if (trackerRef.current === null) {
    trackerRef.current = new CaptureTracker({
      read: getItemDetail,
      onSnapshot: (snapshot) => applyTrackedItem(snapshot.item),
      onRemoved: () => {
        void reload();
      },
    });
  }
  const tracker: CaptureTracker = trackerRef.current;

  useEffect(() => {
    let active = AppState.currentState === 'active';
    tracker.setActive(active);

    const subscription = AppState.addEventListener('change', (next) => {
      const isActive = next === 'active';
      const wasActive = active;
      active = isActive;
      if (isActive && !wasActive) void reload();
      tracker.setActive(isActive);
    });

    return () => {
      subscription.remove();
      tracker.setActive(false);
    };
  }, [tracker, reload]);

  useEffect(() => {
    if (status !== 'signedIn') {
      tracker.clear();
      return;
    }
    for (const item of items) {
      if (item.status === 'queued' || item.status === 'processing') tracker.track(item.id);
    }
  }, [items, status, tracker]);

  const trackItem = useCallback((itemId: Uuid) => tracker.track(itemId), [tracker]);
  const trackerGet = useCallback((itemId: Uuid) => tracker.get(itemId), [tracker]);
  const trackerSubscribe = useCallback(
    (itemId: Uuid, listener: () => void) => tracker.subscribe(itemId, listener),
    [tracker],
  );

  // Stable identity: consumers subscribe in an effect keyed on this value.
  const value = useMemo<CaptureTrackerContextValue>(
    () => ({ trackItem, trackerGet, trackerSubscribe }),
    [trackItem, trackerGet, trackerSubscribe],
  );

  return (
    <CaptureTrackerContext.Provider value={value}>{children}</CaptureTrackerContext.Provider>
  );
}

export function useCaptureTracker(): Pick<CaptureTrackerContextValue, 'trackItem'> {
  const value = useContext(CaptureTrackerContext);
  if (!value) throw new Error('useCaptureTracker must be used inside CaptureTrackerProvider');
  return { trackItem: value.trackItem };
}

export function useCapturedItem(itemId: Uuid | null): {
  snapshot: CaptureEntry['snapshot'];
  tracked: boolean;
  removed: boolean;
  pending: boolean;
  error: boolean;
} {
  const context = useContext(CaptureTrackerContext);
  if (!context) throw new Error('useCapturedItem must be used inside CaptureTrackerProvider');

  const [entry, setEntry] = useState<CaptureEntry>(() =>
    itemId ? context.trackerGet(itemId) : EMPTY_ENTRY,
  );

  useEffect(() => {
    if (!itemId) {
      setEntry(EMPTY_ENTRY);
      return;
    }
    // The tracker mutates its entry in place, so copy it before handing it to
    // React; otherwise the identical reference would bail out of the update.
    const read = () => ({ ...context.trackerGet(itemId) });
    setEntry(read());
    return context.trackerSubscribe(itemId, () => setEntry(read()));
  }, [context, itemId]);

  return {
    snapshot: entry.snapshot,
    tracked: entry.tracked,
    removed: entry.removed,
    pending: entry.pending,
    error: entry.failures > 0,
  };
}
