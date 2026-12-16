import type {NodeOptions} from '@sentry/node';
import {Logger} from '../logger';
import {requireShared} from './dependency';

/**
 * The parts of a Sentry SDK api-chassis uses. `@sentry/node` and the
 * packages built on it (e.g. `@sentry/aws-serverless`) all have them.
 */
export interface SentrySdk {
  init(options: any): unknown;
  getClient(): unknown;
  captureException(error: unknown): unknown;
  withScope(callback: (scope: any) => void): unknown;
  flush(timeout?: number): PromiseLike<unknown>;
}

export interface ISentry {
  /**
   * The project's own Sentry, e.g. `import * as Sentry from
   * '@sentry/aws-serverless'`. Errors are reported through it, whatever its
   * version. Without it, api-chassis uses `@sentry/node`.
   */
  sdk?: SentrySdk;
  /** Initialises Sentry, unless the project already has. */
  dsn?: string;
  /** Passed to `Sentry.init` along with `dsn`. */
  options?: NodeOptions;
}

/**
 * Where an error happened, attached to its Sentry event as the
 * `api-chassis` context. Bodies, query strings and headers are left out.
 */
export interface ReportContext {
  trigger: 'http' | 'sqs' | 'schedule';
  [key: string]: unknown;
}

type NodeSdk = SentrySdk & {SDK_VERSION: string};

/** The SDK passed as `sentry.sdk`. */
let projectSdk: SentrySdk | undefined;
/** Our own @sentry/node: null when it can't be loaded. */
let nodeSdk: NodeSdk | null | undefined;
let nodeSdkError: unknown;

/** Loads @sentry/node, an optional peer dependency, on first use. */
function loadNodeSdk(): NodeSdk | null {
  if (nodeSdk === undefined) {
    try {
      nodeSdk = requireShared<NodeSdk>('@sentry/node');
    } catch (error) {
      nodeSdk = null;
      nodeSdkError = error;
    }
  }
  return nodeSdk;
}

/**
 * The SDK to report through, or undefined when nothing has initialised
 * Sentry. Every SDK registers itself on `globalThis.__SENTRY__` when it's
 * initialised, so without that there's no need to load ours.
 */
function activeSdk(): SentrySdk | undefined {
  if (projectSdk) {
    return projectSdk;
  }
  if (!(globalThis as any).__SENTRY__) {
    return undefined;
  }
  const sdk = loadNodeSdk();
  if (!sdk?.getClient()) {
    warnOnSdkMismatch(sdk);
  }
  return sdk ?? undefined;
}

/**
 * Sets up error reporting: through `sentry.sdk` when it's given, or
 * @sentry/node otherwise. Initialises it when there's a `dsn`, unless the
 * project already has (e.g. from an `instrument.js` loaded with
 * `--import`), in which case that client is used as is.
 */
export function initSentry(sentry?: ISentry) {
  if (sentry?.sdk) {
    projectSdk = sentry.sdk;
  }
  const active = activeSdk();
  if (!sentry?.dsn) {
    return;
  }
  if (active?.getClient()) {
    Logger.info(
      'Sentry is already initialised; ignoring `sentry.dsn` and `sentry.options`',
      {}
    );
    return;
  }

  const sdk = projectSdk ?? loadNodeSdk();
  if (!sdk) {
    throw new Error(
      "`sentry.dsn` is set, but @sentry/node couldn't be loaded. Install @sentry/node, or pass your own Sentry SDK as `sentry.sdk`.",
      {cause: nodeSdkError}
    );
  }

  const {dsn, options = {}} = sentry;

  // HTTP, Express, Postgres and unhandled-rejection integrations are
  // enabled by default in @sentry/node >= 8; Express errors are captured via
  // diagnostics channels, so no request/error middleware is needed.
  sdk.init({
    dsn,
    // Performance Monitoring
    tracesSampleRate: 1.0, // Capture 100% of the transactions, reduce in production!,
    ...options,
  });
}

/** Sentry SDK versions other than ours that have an initialised client. */
function otherInitialisedSdks(ownVersion?: string): string[] {
  const carrier = (globalThis as any).__SENTRY__;
  if (!carrier || typeof carrier !== 'object') {
    return [];
  }
  return Object.keys(carrier).filter(key => {
    if (key === 'version' || key === ownVersion) {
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
 * initialised a different version than the @sentry/node api-chassis
 * resolved, our reports would go nowhere. Says so, once.
 */
function warnOnSdkMismatch(sdk: NodeSdk | null) {
  if (mismatchWarned) {
    return;
  }
  const others = otherInitialisedSdks(sdk?.SDK_VERSION);
  if (others.length) {
    mismatchWarned = true;
    const problem = sdk
      ? `api-chassis loaded @sentry/node ${sdk.SDK_VERSION}`
      : "api-chassis couldn't load @sentry/node";
    Logger.warn(
      `Sentry was initialised with SDK version ${others.join(', ')}, but ${problem}, so it can't report errors. Pass your Sentry to api-chassis as \`sentry: {sdk: Sentry}\`.`,
      {}
    );
  }
}

/** Reports an error to Sentry with where it happened. */
export function captureError(error: unknown, context?: ReportContext) {
  const sdk = activeSdk();
  if (!sdk) {
    return;
  }
  if (!context) {
    sdk.captureException(error);
    return;
  }
  const defined = Object.fromEntries(
    Object.entries(context).filter(([, value]) => value !== undefined)
  );
  sdk.withScope(scope => {
    scope.setTag('chassis.trigger', context.trigger);
    scope.setContext('api-chassis', defined);
    sdk.captureException(error);
  });
}

/**
 * Sends queued Sentry events. Lambda freezes the process once the handler
 * returns, so anything still queued would be lost.
 */
export async function flushSentry(timeout = 2000) {
  const sdk = activeSdk();
  if (sdk?.getClient()) {
    await sdk.flush(timeout);
  }
}
