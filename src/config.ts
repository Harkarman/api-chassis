import type {RedisOptions} from 'ioredis';
import type {ReportContext} from './libs/sentry';
import type {DrizzleDatabase} from './services/databases';

/** Anything with a Joi-style `validateAsync`, e.g. a Joi object schema. */
export interface PayloadSchema {
  validateAsync(value: any, options?: any): Promise<any>;
}

interface IAuthBase {
  /**
   * The shape a token's payload (or the authorizer's claims) must have. The
   * validated value is merged into `req.user`; a payload that fails
   * validation gets a 401. Without it, the whole payload becomes `req.user`.
   */
  payload?: PayloadSchema;
}

/** Forwards the Authorization header to `POST <baseURL>/verify`. */
export interface IVerifyAuth extends IAuthBase {
  mode?: 'verify';
  required: boolean;
  baseURL: string;
}

/**
 * Trusts the API Gateway authorizer (Cognito, JWT or Lambda authorizer) and
 * reads the user from the event's `requestContext.authorizer`. Lambda only.
 */
export interface IAuthorizerAuth extends IAuthBase {
  mode: 'authorizer';
  /** Respond 401 when the event carries no authorizer claims. */
  required: boolean;
}

export type IAuth = IVerifyAuth | IAuthorizerAuth;

/** What a success formatter gets. */
export interface SuccessInfo {
  /** What the service method or route handler returned. */
  data: any;
  /** The status about to be sent (200 unless the service set one on `res`). */
  status: number;
  req?: any;
  res?: any;
}

export interface IResponse {
  /**
   * Send `data` on its own, without the `{message, data}` envelope. Ignored
   * when `format` is set.
   */
  flat?: boolean;
  /**
   * Builds the body of every successful response. Defaults to
   * `{message: 'ok', data}`. If it throws, the request is answered as an
   * error.
   */
  format?(info: SuccessInfo): any;
}

/** How the chassis answers an error. `errors.classify` can change it. */
export interface ErrorClassification {
  status: number;
  /** The message the client sees. */
  message?: string;
  /** Whether the error is reported to Sentry (or `errors.report`). */
  report: boolean;
}

/** What error formatters and reporters get. */
export interface ErrorInfo extends ErrorClassification {
  /** What was thrown. */
  error: unknown;
  req?: any;
  /**
   * Where it happened (trigger, method and path, queue and message id,
   * function name), as attached to the Sentry event.
   */
  context?: ReportContext;
}

/**
 * Project-specific error handling. Each hook is optional; without it the
 * chassis's default applies. A hook that throws is logged and the default
 * is used instead.
 */
export interface IErrors {
  /**
   * Decides the status, client message and whether to report an error.
   * Receives the chassis's own decision; return the fields to change, or
   * nothing to keep it.
   */
  classify?(
    error: unknown,
    defaults: ErrorClassification
  ): Partial<ErrorClassification> | undefined | void;
  /** Builds the error response body. Defaults to `{message}`. */
  format?(info: ErrorInfo): any;
  /** Reports an error. Defaults to `Sentry.captureException`. */
  report?(info: ErrorInfo): void | Promise<void>;
}

export interface ICaching {
  redisUrl: string;
  keyPrefix: string;
  redisOptions?: RedisOptions;
}

/**
 * The Drizzle database, or a function returning it (or a promise of it), for
 * connection details that have to be fetched first, e.g. from SSM.
 */
export type DatabaseInstance =
  DrizzleDatabase | (() => DrizzleDatabase | Promise<DrizzleDatabase>);

export interface IDatabase {
  /**
   * The Drizzle database (`drizzle({client})` with any Postgres driver).
   * Each service's `model` default-exports its `pgTable`.
   */
  instance?: DatabaseInstance;
}

export async function resolveDatabase(
  database?: IDatabase
): Promise<DrizzleDatabase | undefined> {
  const instance = database?.instance;
  return typeof instance === 'function' ? await instance() : instance;
}
