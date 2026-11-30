import { describe, expect, it } from 'vitest';

import { homeListMode, homeShowsSkeletons, showsItemCount, showsMoreNotice } from './home-list';

describe('homeListMode', () => {
  it('keeps loading while a request is in flight', () => {
    expect(homeListMode({ loading: true, error: true, hasLoaded: true, visibleCount: 3 })).toBe('loading');
  });

  it('treats the pre-effect render as loading, not empty', () => {
    expect(homeListMode({ loading: false, error: false, hasLoaded: false, visibleCount: 0 })).toBe('loading');
  });

  it('shows the error state only before any successful load', () => {
    expect(homeListMode({ loading: false, error: true, hasLoaded: false, visibleCount: 0 })).toBe('error');
  });

  it('allows the empty state after a successful zero result', () => {
    expect(homeListMode({ loading: false, error: false, hasLoaded: true, visibleCount: 0 })).toBe('empty');
  });

  it('keeps stale items visible when a refresh fails', () => {
    expect(homeListMode({ loading: false, error: true, hasLoaded: true, visibleCount: 2 })).toBe('items');
  });

  it('shows items when rows are visible', () => {
    expect(homeListMode({ loading: false, error: false, hasLoaded: true, visibleCount: 2 })).toBe('items');
  });
});

describe('homeShowsSkeletons', () => {
  const idle = { demoLoading: false, itemsLoading: false, refreshing: false, hasLoaded: false };

  it('shows skeletons on the first load', () => {
    expect(homeShowsSkeletons({ ...idle, itemsLoading: true })).toBe(true);
  });

  it('shows skeletons for the demo loading preview', () => {
    expect(homeShowsSkeletons({ ...idle, demoLoading: true, hasLoaded: true })).toBe(true);
  });

  it('keeps known rows during a capture-triggered background reload', () => {
    expect(homeShowsSkeletons({ ...idle, itemsLoading: true, hasLoaded: true })).toBe(false);
  });

  it('keeps known rows during a pull-to-refresh after success', () => {
    expect(homeShowsSkeletons({ ...idle, refreshing: true, hasLoaded: true })).toBe(false);
  });

  it('does not show skeletons before the first result while idle', () => {
    expect(homeShowsSkeletons(idle)).toBe(false);
  });
});

describe('capture-triggered refresh failure', () => {
  it('preserves the known page and paging notice when a background refresh fails after a successful page', () => {
    const mode = homeListMode({ loading: false, error: true, hasLoaded: true, visibleCount: 2 });

    expect(mode).toBe('items');
    expect(showsMoreNotice({ hasMore: true, hasResult: true, filteredZero: false, demoPreview: false })).toBe(true);
  });
});

describe('showsItemCount', () => {
  it('hides the count before any result is known', () => {
    expect(showsItemCount({ mode: 'loading', hasResult: false })).toBe(false);
  });

  it('shows the count for a known zero result', () => {
    expect(showsItemCount({ mode: 'empty', hasResult: true })).toBe(true);
  });

  it('keeps the count while refreshing a known result', () => {
    expect(showsItemCount({ mode: 'loading', hasResult: true })).toBe(true);
  });

  it('hides the count in a first-load error', () => {
    expect(showsItemCount({ mode: 'error', hasResult: false })).toBe(false);
  });
});

describe('showsMoreNotice', () => {
  const known = { hasMore: true, hasResult: true, filteredZero: false, demoPreview: false };

  it('keeps the paging notice for a known result while a real refresh loads', () => {
    expect(showsMoreNotice(known)).toBe(true);
  });

  it('hides the notice before the first result is known', () => {
    expect(showsMoreNotice({ ...known, hasResult: false })).toBe(false);
  });

  it('hides the notice when the filter matches nothing so the scope hint stands alone', () => {
    expect(showsMoreNotice({ ...known, filteredZero: true })).toBe(false);
  });

  it('hides the notice when there are no older items', () => {
    expect(showsMoreNotice({ ...known, hasMore: false })).toBe(false);
  });

  it('hides the notice in a forced demo preview', () => {
    expect(showsMoreNotice({ ...known, demoPreview: true })).toBe(false);
  });
});
