import { describe, expect, it } from 'vitest';

import { createLatestRequestGate } from './latest-request';

describe('latest request gate', () => {
  it('accepts the newest request and supersedes the previous one', () => {
    const gate = createLatestRequestGate();
    const first = gate.begin();
    const second = gate.begin();

    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(true);
  });

  it('makes every pending request stale on unmount', () => {
    const gate = createLatestRequestGate();
    const request = gate.begin();

    gate.invalidate();

    expect(gate.isCurrent(request)).toBe(false);
  });

  it('does not resurrect a request after a later begin', () => {
    const gate = createLatestRequestGate();
    const first = gate.begin();
    const second = gate.begin();
    gate.invalidate();

    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(false);
    expect(gate.isCurrent(gate.begin())).toBe(true);
  });
});
