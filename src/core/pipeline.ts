import type {
  ErrorClassification,
  ErrorInfo,
  IAuth,
  IErrors,
  IResponse,
  PayloadSchema,
} from '../config';
import {BadRequest, HttpError, isHttpError, Unauthorized} from '../errors';
import {isInternalRequest} from '../libs/internal-token';
import {captureError, type ReportContext} from '../libs/sentry';
import {Logger} from '../logger';
import {AuthService} from '../services/auth';

export type ServiceMethod =
  'find' | 'get' | 'create' | 'update' | 'patch' | 'remove';

/** Express's `req`, or the request object a Lambda handler builds. */
export interface PipelineRequest {
  headers: Record<string, any>;
  user?: any;
  /** The API Gateway request context, for `auth.mode: 'authorizer'`. */
  requestContext?: any;
  [key: string]: any;
}

export interface PipelineOptions {
  auth?: IAuth;
  response?: IResponse;
  errors?: IErrors;
}

export interface PipelineResult {
  /** Unset on success, so a status the service set on `res` is kept. */
  status?: number;
  body: any;
  /** True when the error was sent to Sentry. */
  reported?: boolean;
}

/** A service instance with its validator and hooks, ready to serve. */
export interface ServiceEntry {
  name: string;
  service: any;
  validator?: any;
  hooks?: any;
}

export interface ServiceCall {
  id?: string;
  query: any;
  body: any;
  req: PipelineRequest;
  res?: any;
}

/** Where an error happened, for the error log. */
export interface ErrorContext {
  baseUrl?: string;
  url?: string;
}

/** Anything with a Joi-style `validateAsync`. */
export type Schema = PayloadSchema;

export interface RouteContext {
  params: Record<string, any>;
  query: any;
  body: any;
  user?: any;
  req: PipelineRequest;
  res?: any;
}

/** A single endpoint that isn't CRUD on a table. */
export interface RouteDefinition<R = any> {
  /** Set to false to skip the auth check, like `auth = false` on a service. */
  auth?: boolean;
  /** Validated after the before hooks; the validated values are passed on. */
  validate?: {params?: Schema; query?: Schema; body?: Schema};
  /** Called with `(ctx, req, res, previousHookResult)`. */
  before?: Function[];
  /** Called with `(ctx, req, res, result, previousHookResult)`. */
  after?: Function[];
  /** Fields left out of the error log's copy of the body. */
  ignoreErrorBodyKeys?: string[];
  handler(ctx: RouteContext): R | Promise<R>;
}

/** Where each method's query (validated by find/get/remove) or body sits. */
const VALIDATED_PARAMETER: Record<ServiceMethod, number> = {
  find: 0,
  get: 1,
  create: 0,
  patch: 1,
  update: 1,
  remove: 1,
};

export async function validateValue(schema: Schema | undefined, value: any) {
  if (!schema) {
    return value;
  }
  try {
    return await schema.validateAsync(value);
  } catch (error: any) {
    Logger.error('Error', {
      message: error?.message,
      error,
    });
    return new BadRequest(error.message);
  }
}

async function validate(Validator: any, func: string, value: any) {
  const schema = await Validator[func];
  if (schema) {
    return validateValue(schema(), value);
  }
}

async function hooks(Hooks: any, func: string, parameters: any[]) {
  const allHooks = Hooks[func] ?? [];
  let data = null;
  for (const hook of allHooks) {
    const hookData: any = await hook?.(...[...parameters, data]);
    data = hookData;
  }
  return {
    allHooks,
    data,
  };
}

/**
 * Reads the JWT payload. It does NOT check the signature: only call it after
 * the auth service's /verify endpoint has accepted the token.
 */
export function getJWTDecoded(accessToken: string) {
  try {
    const token = accessToken.replace(/^Bearer\s+/i, '');
    const payload = token.split('.')[1];
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return decoded && typeof decoded === 'object' && !Array.isArray(decoded)
      ? decoded
      : {};
  } catch (error) {
    Logger.error('getJWTDecoded', error);
    return {};
  }
}

/** Checks a verified token's payload against the configured schema. */
async function validatePayload(
  schema: PayloadSchema | undefined,
  payload: any
) {
  if (!schema) {
    return payload;
  }
  try {
    return await schema.validateAsync(payload);
  } catch (error: any) {
    // Logged, not returned: the message would describe the expected claims.
    Logger.warn('Token payload rejected', {message: error?.message});
    return new Unauthorized("You don't have permission");
  }
}

/**
 * The claims an API Gateway authorizer passed on, whichever kind it is:
 * HTTP API JWT, Lambda or IAM authorizers, REST API Cognito authorizers, or
 * a REST API Lambda authorizer's context.
 */
export function getAuthorizerClaims(authorizer: any) {
  if (!authorizer || typeof authorizer !== 'object') {
    return undefined;
  }
  const claims =
    authorizer.jwt?.claims ??
    authorizer.lambda ??
    authorizer.iam ??
    authorizer.claims;
  if (claims) {
    return claims;
  }
  const context = {...authorizer};
  delete context.integrationLatency;
  return Object.keys(context).length ? context : undefined;
}

/** Sets `req.user` from the configured auth, or throws a 401. */
async function authenticate(
  req: PipelineRequest,
  auth: IAuth | undefined,
  enabled: boolean
) {
  if (!auth || !enabled || isInternalRequest(req)) {
    return;
  }
  let tokenUser: any;
  if (auth.mode === 'authorizer') {
    const claims = getAuthorizerClaims(req.requestContext?.authorizer);
    if (!claims) {
      if (auth.required) {
        new Unauthorized("You don't have permission");
      }
      return;
    }
    tokenUser = await validatePayload(auth.payload, claims);
  } else {
    const {required, baseURL} = auth;
    if (!required || !baseURL) {
      return;
    }
    const authorization = req.headers['authorization'];
    if (!authorization) {
      new Unauthorized("You don't have permission");
    }

    const authService = new AuthService({
      baseURL: baseURL,
      axiosConfig: {
        headers: {
          Authorization: authorization,
        },
      },
    });

    // Throws (401 etc.) unless the auth service accepts the token, so the
    // payload decoded below has been verified.
    await authService.verify();

    tokenUser = await validatePayload(
      auth.payload,
      getJWTDecoded(authorization)
    );
  }
  req.user = {...(req.user ?? {}), ...tokenUser};
}

/** The chassis's own decision for an error, used without `errors.classify`. */
function defaultClassification(error: any): ErrorClassification {
  const report = !error?.ignoreError;
  if (isHttpError(error)) {
    return {status: error.status, message: error.message, report};
  }
  if (error instanceof Error) {
    return {status: 500, message: 'Something went wrong', report};
  }
  if (typeof error === 'object') {
    // Express 5 rejects invalid status codes instead of sending them.
    const status = Number.isInteger(error?.status) ? error.status : 500;
    return {status, message: error?.message, report};
  }
  return {status: 500, message: 'Something went wrong', report};
}

const isStatus = (status: unknown): status is number =>
  Number.isInteger(status) &&
  (status as number) >= 100 &&
  (status as number) <= 599;

/**
 * Runs one of the project's hooks. A hook that throws is logged and treated
 * as missing, so a broken formatter can't stop errors being answered.
 */
async function projectHook<T>(
  name: string,
  hook: (() => T | Promise<T>) | undefined
): Promise<{value: T} | undefined> {
  if (!hook) {
    return undefined;
  }
  try {
    return {value: await hook()};
  } catch (error) {
    Logger.error(`${name} threw; using the default instead`, {error});
    return undefined;
  }
}

/** Where an error happened and what was sent, for the error log. */
export interface ErrorLog extends ErrorContext {
  id?: string;
  body: any;
  query: any;
  ignoreErrorBodyKeys?: string[];
}

/** Classifies an error through `errors.classify`, without reporting it. */
export async function classifyError(
  error: any,
  options: PipelineOptions,
  req?: PipelineRequest
): Promise<ErrorInfo> {
  const hooks = options.errors;
  const defaults = defaultClassification(error);
  const custom = (
    await projectHook(
      'errors.classify',
      hooks?.classify && (() => hooks.classify!(error, defaults))
    )
  )?.value;
  return {
    status: isStatus(custom?.status) ? custom.status : defaults.status,
    message: custom?.message ?? defaults.message,
    report: custom?.report ?? defaults.report,
    error,
    req,
  };
}

/** Reports a classified error, through `errors.report` or to Sentry. */
export async function reportError(info: ErrorInfo, options: PipelineOptions) {
  if (!info.report) {
    return;
  }
  const hooks = options.errors;
  const reported = await projectHook(
    'errors.report',
    hooks?.report && (() => hooks.report!(info))
  );
  // Missing, or it threw: fall back to Sentry.
  if (!reported) {
    captureError(info.error, info.context);
  }
}

/** Where an HTTP request's error happened, for Sentry. */
function httpContext(req?: PipelineRequest): ReportContext {
  const lambda = req?.context as any;
  return {
    trigger: 'http',
    method: req?.method,
    path: (req?.originalUrl ?? req?.path)?.split('?')[0],
    requestId: req?.requestContext?.requestId ?? req?.headers?.['x-request-id'],
    awsRequestId: lambda?.awsRequestId,
    functionName: lambda?.functionName,
  };
}

/**
 * Answers an error: classifies it, reports it if needed and builds the
 * body, through the project's `errors` hooks when it has them. Logs it when
 * `log` is given; errors the chassis raises itself (an unrouted method, a
 * missing record) aren't logged.
 */
export async function handleError(
  error: any,
  options: PipelineOptions,
  req?: PipelineRequest,
  log?: ErrorLog
): Promise<PipelineResult> {
  const info = await classifyError(error, options, req);
  info.context = httpContext(req);

  if (log) {
    const {ignoreErrorBodyKeys, body, ...context} = log;
    const errorBody = JSON.parse(JSON.stringify(body ?? {}));
    (ignoreErrorBodyKeys ?? ['token', 'error', 'password']).forEach(key => {
      delete errorBody[key];
    });
    Logger.error('Error', {
      ...context,
      body: errorBody,
      message: error?.message,
      error,
    });
  }

  await reportError(info, options);

  const hooks = options.errors;
  const formatted = await projectHook(
    'errors.format',
    hooks?.format && (() => hooks.format!(info))
  );
  return {
    status: info.status,
    body: formatted ? formatted.value : {message: info.message},
    reported: info.report,
  };
}

/** The body of a successful response, through `response.format` if set. */
async function successBody(
  data: any,
  options: PipelineOptions,
  req: PipelineRequest,
  res: any
) {
  const {format, flat} = options.response ?? {};
  if (format) {
    // Not guarded: a formatter that throws fails the request like any other
    // error, which is then answered through the error hooks.
    return format({data, status: res?.statusCode ?? 200, req, res});
  }
  return flat ? data : {message: 'ok', data};
}

/** Runs one service method: auth, hooks, validation, the method, after hooks. */
export async function runService(
  entry: ServiceEntry,
  func: ServiceMethod,
  call: ServiceCall,
  options: PipelineOptions,
  log: ErrorContext = {}
): Promise<PipelineResult> {
  const {service, validator: Validator, hooks: Hooks} = entry;
  const {id, query, body, req, res} = call;

  try {
    await authenticate(req, options.auth, service.auth !== false);

    const user = req.user;
    let parameters: any[] = [];
    switch (func) {
      case 'find':
        parameters = [query, user, req, res];
        break;
      case 'get':
        parameters = [id, query, user, req, res];
        break;
      case 'create':
        parameters = [body, query, user, req, res];
        break;
      case 'patch':
        parameters = [id, body, query, user, req, res];
        break;
      case 'update':
        parameters = [id, body, query, user, req, res];
        break;
      case 'remove':
        parameters = [id, query, user, req, res];
        break;
    }
    if (Hooks) {
      if (Hooks?.before) {
        await hooks(Hooks.before, 'all', parameters);
        await hooks(Hooks.before, func, parameters);
      }
      await hooks(Hooks, 'all', parameters);
      await hooks(Hooks, func, parameters);
    }

    if (service[func] == undefined) {
      return handleError(new HttpError(404, 'Not found'), options, req);
    }
    if (Validator) {
      const index = VALIDATED_PARAMETER[func];
      const validated = await validate(Validator, func, parameters[index]);
      // Pass on the validated value, with the schema's defaults and
      // conversions applied.
      if (validated !== undefined) {
        parameters[index] = validated;
      }
    }

    const response = await service[func](...parameters);
    let data = response;

    if (Hooks?.after) {
      const {data: allHookData} = await hooks(Hooks.after, 'all', [
        ...parameters,
        data,
      ]);
      const {data: hookData} = await hooks(Hooks.after, func, [
        ...parameters,
        data,
      ]);
      const finalHookData = hookData ?? allHookData;
      if (finalHookData) {
        data = finalHookData;
      }
    }

    if (response == null) {
      const message = id ? `No record found for ${id}` : 'Bad Request';
      return handleError(new HttpError(400, message), options, req);
    }

    return {body: await successBody(data, options, req, res)};
  } catch (error: any) {
    return handleError(error, options, req, {
      ...log,
      id,
      body,
      query,
      ignoreErrorBodyKeys: service.ignoreErrorBodyKeys,
    });
  }
}

/** Runs a route: auth, before hooks, validation, the handler, after hooks. */
export async function runRoute(
  route: RouteDefinition,
  call: Omit<ServiceCall, 'id'> & {params: Record<string, any>},
  options: PipelineOptions,
  log: ErrorContext = {}
): Promise<PipelineResult> {
  const {params, query, body, req, res} = call;
  try {
    await authenticate(req, options.auth, route.auth !== false);

    const ctx: RouteContext = {params, query, body, user: req.user, req, res};
    await hooks(route, 'before', [ctx, req, res]);
    ctx.params = await validateValue(route.validate?.params, ctx.params);
    ctx.query = await validateValue(route.validate?.query, ctx.query);
    ctx.body = await validateValue(route.validate?.body, ctx.body);

    let data = await route.handler(ctx);
    const {data: hookData} = await hooks(route, 'after', [ctx, req, res, data]);
    if (hookData) {
      data = hookData;
    }

    data ??= null;
    return {body: await successBody(data, options, req, res)};
  } catch (error: any) {
    return handleError(error, options, req, {
      ...log,
      body,
      query,
      ignoreErrorBodyKeys: route.ignoreErrorBodyKeys,
    });
  }
}
