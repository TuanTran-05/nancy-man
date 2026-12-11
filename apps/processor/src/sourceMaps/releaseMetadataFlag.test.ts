import { describe, expect, it, vi } from 'vitest';

import { createReleaseMetadataFlagReader } from './releaseMetadataFlag.js';

describe('createReleaseMetadataFlagReader', () => {
  it('reads the current release_metadata row on every call and defaults missing rows to off', async () => {
    const queryWithSignal = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ enabled: true }] })
      .mockResolvedValueOnce({ rows: [] });
    const readEnabled = createReleaseMetadataFlagReader({ queryWithSignal });
    const signal = new AbortController().signal;

    await expect(readEnabled(signal)).resolves.toBe(true);
    await expect(readEnabled(signal)).resolves.toBe(false);
    expect(queryWithSignal).toHaveBeenNthCalledWith(
      1,
      'SELECT enabled FROM ops_feature_flags WHERE key = $1',
      ['release_metadata'],
      signal
    );
    expect(queryWithSignal).toHaveBeenCalledTimes(2);
  });
});
