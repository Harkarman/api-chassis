import * as Sentry from '@sentry/node';
import {Logger} from '../logger';

export interface ISentry {
  dsn: string;
  options?: Sentry.NodeOptions;
}

/**
 * Where an error happened, attached to its Sentry event as the
 * `api-chassis` context. Bodies, query strings and headers are left out.
 */
export interface ReportContext {
  trigger: 'http' | 'sqs' | 'schedule';
  [key: string]: unknown;
}

/**
 * Initialises Sentry, unless the project already has (e.g. from an
 * `instrument.js` loaded with `--import`), in which case that client is
 * used as is.
 */
export function initSentry(sentry?: ISentry) {
  if (Sentry.getClient()) {
    if (sentry?.dsn) {
      Logger.info(
        'Sentry is already initialised; ignoring the `sentry` option',
        {}
      );
    }
    return;
  }
  warnOnSdkMismatch();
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

/** Sentry SDK versions other than ours that have an initialised client. */
function otherInitialisedSdks(): string[] {
  const carrier = (globalThis as any).__SENTRY__;
  if (!carrier || typeof carrier !== 'object') {
    return [];
  }
  return Object.keys(carrier).filter(key => {
    if (key === 'version' || key === Sentry.SDK_VERSION) {
      return false;
    }
    const scopes = carrier[key];
    return !!(
      scopes?.defaultCurrentScope?.getClient?.() ??
      scopes?.defaultIsolationScope?.getClient?.() ??
      scopes?.stack?.getScope?.()?.getClient?.()
    );
  });
}

let mismatchWarned = false;

/**
 * Sentry keeps each SDK version's state apart, so when the project
 * initialised a different version of @sentry/node than the one api-chassis
 * resolved, our reports would go nowhere. Says so, once.
 */
function warnOnSdkMismatch() {
  if (mismatchWarned) {
    return;
  }
  const others = otherInitialisedSdks();
  if (others.length) {
    mismatchWarned = true;
    Logger.warn(
      `Sentry was initialised with @sentry/node ${others.join(', ')}, but api-chassis loaded ${Sentry.SDK_VERSION}, so it can't report errors. Add @sentry/node@${others[0]} to your project's dependencies.`,
      {}
    );
  }
}

/** Reports an error to Sentry with where it happened. */
export function captureError(error: unknown, context?: ReportContext) {
  if (!Sentry.getClient()) {
    warnOnSdkMismatch();
  }
  if (!context) {
    Sentry.captureException(error);
    return;
  }
  const defined = Object.fromEntries(
    Object.entries(context).filter(([, value]) => value !== undefined)
  );
  Sentry.withScope(scope => {
    scope.setTag('chassis.trigger', context.trigger);
    scope.setContext('api-chassis', defined);
    Sentry.captureException(error);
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
