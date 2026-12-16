import {afterEach, describe, expect, it, vi} from 'vitest';
import {captureError, initSentry} from '../../src/libs/sentry';
import {Logger} from '../../src/logger';

describe('Sentry SDK mismatch', () => {
  afterEach(() => {
    delete (globalThis as any).__SENTRY__?.['10.61.0'];
    vi.restoreAllMocks();
  });

  it('warns once when another @sentry/node version holds the client', () => {
    // What @sentry/aws-serverless 10.61 leaves behind after Sentry.init.
    const carrier = ((globalThis as any).__SENTRY__ ??= {});
    carrier['10.61.0'] = {defaultCurrentScope: {getClient: () => ({})}};
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});

    initSentry();
    captureError(new Error('lost'));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(
      /SDK version 10\.61\.0, but api-chassis loaded @sentry\/node .*sentry: \{sdk: Sentry\}/
    );
  });
});
