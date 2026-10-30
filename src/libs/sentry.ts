import * as Sentry from '@sentry/node';

export interface ISentry {
  dsn: string;
  options?: Sentry.NodeOptions;
}

export function initSentry(sentry?: ISentry) {
  if (!sentry?.dsn) {
    return;
  }

  const {dsn, options = {}} = sentry;

  // HTTP, Express, Postgres and unhandled-rejection integrations are
  // enabled by default in @sentry/node >= 8; Express errors are captured via
  // diagnostics channels, so no request/error middleware is needed.
  Sentry.init({
    dsn,
    // Performance Monitoring
    tracesSampleRate: 1.0, // Capture 100% of the transactions, reduce in production!,
    ...options,
  });
}

/**
 * Sends queued Sentry events. Lambda freezes the process once the handler
 * returns, so anything still queued would be lost.
 */
export async function flushSentry(timeout = 2000) {
  if (Sentry.getClient()) {
    await Sentry.flush(timeout);
  }
}
