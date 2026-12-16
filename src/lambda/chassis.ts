import {MicroServices, Services} from '../app';
import {
  resolveDatabase,
  type IAuth,
  type IErrors,
  type ICaching,
  type IDatabase,
  type IResponse,
} from '../config';
import {
  classifyError,
  handleError,
  reportError,
  runRoute,
  runService,
  type PipelineOptions,
  type PipelineResult,
  type RouteDefinition,
  type Schema,
  type ServiceEntry,
  type ServiceMethod,
  validateValue,
} from '../core/pipeline';
import {
  createServiceEntry,
  serviceName,
  type ServiceBundle,
} from '../core/service-entry';
import {HttpError, isHttpError} from '../errors';
import {Cache} from '../libs/cache';
import {flushSentry, initSentry, type ISentry} from '../libs/sentry';
import {Logger} from '../logger';
import type {DrizzleDatabase} from '../services/databases';
import {addMicroService} from '../services/register-micro-services';
import {
  toLambdaRequest,
  type ApiGatewayEvent,
  type ApiGatewayResult,
  type LambdaRequest,
} from './event';
import {
  eachWithConcurrency,
  orderedGroups,
  parseJsonBody,
  queueName,
  scheduleInput,
  toSqsMessage,
  type SqsBatchResponse,
  type SqsEvent,
  type SqsMessage,
  type SqsRecord,
} from './events';
import {
  corsHeaders,
  isPreflight,
  LambdaResponse,
  toResult,
  type CorsOptions,
} from './response';

type Class<T = any> = new (...args: any[]) => T;

export interface LambdaConfig {
  /** `instance` may be an async function, called once per container. */
  database?: IDatabase;
  auth?: IAuth;
  response?: IResponse;
  /** Project-specific error statuses, bodies and reporting. */
  errors?: IErrors;
  /** CORS headers for every response, and answers to preflight requests. */
  cors?: CorsOptions | boolean;
  sentry?: ISentry;
  caching?: ICaching;
  /**
   * Services to register up front, so `Services.get()` finds them even in
   * handlers that don't serve them. Services passed to `http()` are
   * registered too.
   */
  services?: ServiceBundle[];
  /** Micro-service definitions: what `micro-services/` files default-export. */
  microServices?: Class[];
  logger?: {
    /** Log one line per request, SQS batch or scheduled run. Defaults to true. */
    requests?: boolean;
  };
}

export interface HttpOptions {
  /**
   * Always run this method. Without it, the method follows the HTTP method
   * and whether the id path parameter is present, as on Express.
   */
  method?: ServiceMethod;
  /** The path parameter holding the id, e.g. `{id}`. Defaults to `id`. */
  idParam?: string;
}

export interface SqsOptions<T = any> {
  /** Parse the body as JSON (the default) or pass the text on as is. */
  body?: 'json' | 'text';
  /** Validates the parsed body; the processor receives the validated value. */
  validate?: Schema;
  /**
   * How many messages (or FIFO message groups) to process at once. Messages
   * in the same FIFO group always run one after another. Defaults to 1.
   */
  concurrency?: number;
  /**
   * Whether a failed message should be retried. Return false to log, report
   * and drop it instead. Defaults to retrying every failure.
   */
  shouldRetry?(error: unknown, message: SqsMessage<T>): boolean;
  /**
   * What to do when messages should be retried, once the batch has been
   * processed:
   *
   * - `'throw'` (the default): throw, so Lambda retries the whole batch,
   *   including the messages that succeeded.
   * - `'return'`: return the failed messages as `batchItemFailures`, so only
   *   those are retried. The event source must have `functionResponseType:
   *   ReportBatchItemFailures`; without it Lambda ignores the list and
   *   deletes the failed messages.
   */
  onFailure?: 'throw' | 'return';
}

export interface ScheduleOptions {
  /** Validates the input; the handler receives the validated value. */
  validate?: Schema;
}

export type LambdaHandler = (
  event: ApiGatewayEvent,
  context?: unknown
) => Promise<ApiGatewayResult>;

/** The service method for an HTTP method, as Express routes them. */
function methodFor(
  httpMethod: string,
  hasId: boolean
): ServiceMethod | undefined {
  switch (httpMethod) {
    case 'GET':
      return hasId ? 'get' : 'find';
    case 'POST':
      return hasId ? undefined : 'create';
    case 'PATCH':
      return hasId ? 'patch' : undefined;
    case 'PUT':
      return hasId ? 'update' : undefined;
    case 'DELETE':
      return hasId ? 'remove' : undefined;
  }
}

export class LambdaChassis {
  private readonly bundles = new Map<string, ServiceBundle>();
  private readonly entries = new Map<ServiceBundle, ServiceEntry>();
  private readonly services: Record<string, any> = {};
  private readonly options: PipelineOptions;
  private db?: DrizzleDatabase;
  private initialising?: Promise<void>;
  private initialised = false;

  constructor(private readonly config: LambdaConfig = {}) {
    this.options = {
      auth: config.auth,
      response: config.response,
      errors: config.errors,
    };
    initSentry(config.sentry);
    if (config.caching) {
      Cache.connect(config.caching);
    }
    const microServices = {};
    config.microServices?.forEach(Definition =>
      addMicroService(microServices, new Definition())
    );
    MicroServices.set(microServices);
    Services.set(this.services);
    config.services?.forEach(bundle => this.register(bundle));
  }

  /**
   * Connects the database and creates the registered services. Runs once
   * per container, on the first request; after a failure the next request
   * tries again.
   */
  ready(): Promise<void> {
    this.initialising ??= this.init().catch(error => {
      this.initialising = undefined;
      throw error;
    });
    return this.initialising;
  }

  /**
   * A handler serving a service. Takes a `defineService` bundle, or just a
   * service class when it has no model, validator or hooks.
   */
  http(
    service: ServiceBundle | Class,
    options: ServiceMethod | HttpOptions = {}
  ): LambdaHandler {
    const bundle = this.register(
      typeof service === 'function' ? {service} : service
    );
    const {method, idParam = 'id'} =
      typeof options === 'string' ? {method: options} : options;

    return this.handler((req, res) => {
      const id = req.params[idParam];
      const func = method ?? methodFor(req.method, id !== undefined);
      if (!func) {
        return handleError(new HttpError(404, 'Not found'), this.options, req);
      }
      return runService(
        this.entry(bundle),
        func,
        {id, query: req.query, body: req.body, req, res},
        this.options,
        {url: req.path}
      );
    });
  }

  /** A handler for an endpoint that isn't CRUD on a table. */
  route(route: RouteDefinition): LambdaHandler {
    return this.handler((req, res) =>
      runRoute(
        route,
        {params: req.params, query: req.query, body: req.body, req, res},
        this.options,
        {url: req.path}
      )
    );
  }

  /**
   * A handler for an SQS event source. `processor` runs once per message;
   * a message whose processor throws is retried (or dropped, see
   * `shouldRetry`) without affecting the rest of the batch.
   */
  sqs<T = any>(
    processor: (message: SqsMessage<T>) => unknown,
    options: SqsOptions<T> = {}
  ): (event: SqsEvent, context?: unknown) => Promise<SqsBatchResponse> {
    const {
      body = 'json',
      validate,
      concurrency = 1,
      shouldRetry,
      onFailure = 'throw',
    } = options;

    return async (event, context) => {
      const started = Date.now();
      const records = event?.Records ?? [];
      // Throws on start-up failure, so Lambda retries the whole batch.
      await this.ready();

      const failed = new Set<string>();
      let firstError: unknown;
      let dropped = 0;
      let reported = false;

      const processOne = async (record: SqsRecord) => {
        const message = toSqsMessage(record, context) as SqsMessage<T>;
        try {
          if (body === 'json') {
            message.body = parseJsonBody(message.rawBody);
          }
          message.body = await validateValue(validate, message.body);
          await processor(message);
          return true;
        } catch (error) {
          const info = await classifyError(error, this.options);
          const lambda = context as any;
          const retry =
            !shouldRetry || this.retryDecision(shouldRetry, error, message);
          Logger.error('SQS message failed', {
            queue: queueName(record),
            messageId: record.messageId,
            groupId: record.attributes?.MessageGroupId,
            receiveCount: record.attributes?.ApproximateReceiveCount,
            outcome: retry ? 'retry' : 'dropped',
            message: (error as any)?.message,
            error,
          });
          info.context = {
            trigger: 'sqs',
            queue: queueName(record),
            messageId: record.messageId,
            groupId: record.attributes?.MessageGroupId,
            receiveCount: message.receiveCount,
            outcome: retry ? 'retry' : 'dropped',
            awsRequestId: lambda?.awsRequestId,
            functionName: lambda?.functionName,
          };
          await reportError(info, this.options);
          reported ||= info.report;
          if (retry) {
            firstError ??= error;
            failed.add(record.messageId);
            return false;
          }
          dropped++;
          return true;
        }
      };

      await eachWithConcurrency(
        orderedGroups(records),
        concurrency,
        async group => {
          for (const [index, record] of group.entries()) {
            if (!(await processOne(record))) {
              // Keep FIFO order: the rest of this group waits for the retry.
              group
                .slice(index + 1)
                .forEach(rest => failed.add(rest.messageId));
              return;
            }
          }
        }
      );

      if (reported) {
        await flushSentry();
      }
      if (this.config.logger?.requests !== false) {
        Logger.info(
          `SQS ${queueName(records[0] ?? ({} as SqsRecord)) ?? ''} ${records.length} messages, ${failed.size} to retry, ${dropped} dropped ${Date.now() - started}ms`
        );
      }
      if (failed.size && onFailure !== 'return') {
        throw new Error(
          `${failed.size} of ${records.length} SQS messages failed; retrying the batch`,
          {cause: firstError}
        );
      }
      // Keep the batch's order, as Lambda expects for FIFO queues.
      return {
        batchItemFailures: records
          .filter(record => failed.has(record.messageId))
          .map(record => ({itemIdentifier: record.messageId})),
      };
    };
  }

  /**
   * A handler for a scheduled (EventBridge or EventBridge Scheduler)
   * invocation. Errors are logged and reported, then rethrown so the
   * invocation counts as failed.
   */
  schedule<T = any, R = unknown>(
    handler: (input: T, invocation: {event: any; context?: unknown}) => R,
    options: ScheduleOptions = {}
  ): (event: any, context?: unknown) => Promise<Awaited<R>> {
    return async (event, context): Promise<Awaited<R>> => {
      const started = Date.now();
      const name = (context as any)?.functionName ?? 'schedule';
      try {
        await this.ready();
        const input = await validateValue(
          options.validate,
          scheduleInput(event)
        );
        const result = await handler(input, {event, context});
        if (this.config.logger?.requests !== false) {
          Logger.info(`SCHEDULE ${name} ok ${Date.now() - started}ms`);
        }
        return result;
      } catch (error) {
        const info = await classifyError(error, this.options);
        info.context = {
          trigger: 'schedule',
          functionName: (context as any)?.functionName,
          awsRequestId: (context as any)?.awsRequestId,
        };
        Logger.error(`SCHEDULE ${name} failed`, {
          message: (error as any)?.message,
          error,
        });
        await reportError(info, this.options);
        if (info.report) {
          await flushSentry();
        }
        throw error;
      }
    };
  }

  private retryDecision<T>(
    shouldRetry: NonNullable<SqsOptions<T>['shouldRetry']>,
    error: unknown,
    message: SqsMessage<T>
  ) {
    try {
      return shouldRetry(error, message);
    } catch (hookError) {
      Logger.error('shouldRetry threw; retrying the message', {
        error: hookError,
      });
      return true;
    }
  }

  private async init() {
    this.db = await resolveDatabase(this.config.database);
    for (const bundle of this.bundles.values()) {
      this.entry(bundle);
    }
    this.initialised = true;
  }

  private register(bundle: ServiceBundle): ServiceBundle {
    const name = serviceName(bundle);
    const existing = this.bundles.get(name);
    if (
      existing &&
      existing !== bundle &&
      existing.service !== bundle.service
    ) {
      throw new Error(
        `Two services are named "${name}"; give one a different \`name\` in defineService()`
      );
    }
    if (!existing) {
      this.bundles.set(name, bundle);
      // Registered after start-up, e.g. by a handler module loaded late.
      if (this.initialised) {
        this.entry(bundle);
      }
    }
    return existing ?? bundle;
  }

  private entry(bundle: ServiceBundle): ServiceEntry {
    let entry = this.entries.get(bundle);
    if (!entry) {
      const name = serviceName(bundle);
      entry = createServiceEntry(name, bundle, this.db);
      this.entries.set(bundle, entry);
      this.services[name] = entry.service;
    }
    return entry;
  }

  private handler(
    run: (
      req: LambdaRequest,
      res: LambdaResponse
    ) => PipelineResult | Promise<PipelineResult>
  ): LambdaHandler {
    return async (event, context) => {
      const started = Date.now();
      const res = new LambdaResponse();
      let req: LambdaRequest;
      let bodyError: unknown;
      try {
        req = toLambdaRequest(event, context);
      } catch (error) {
        if (!isHttpError(error)) {
          throw error;
        }
        // Malformed JSON: answer it with the rest of the request intact.
        bodyError = error;
        req = toLambdaRequest({...event, body: null}, context);
      }

      const cors = corsHeaders(this.config.cors, req);
      if (isPreflight(req)) {
        return toResult(204, undefined, cors);
      }

      let result: PipelineResult;
      if (bodyError) {
        result = await handleError(bodyError, this.options, req);
      } else {
        try {
          await this.ready();
          result = await run(req, res);
        } catch (error) {
          // Start-up failed (e.g. the database factory threw).
          Logger.error('api-chassis failed to start', {error});
          result = await handleError(error, this.options, req);
        }
      }
      if (result.reported) {
        await flushSentry();
      }

      const status = result.status ?? res.statusCode;
      if (this.config.logger?.requests !== false) {
        Logger.info(
          `HTTP ${req.method} ${req.originalUrl} ${status} ${Date.now() - started}ms`
        );
      }
      return toResult(status, result.body, {...cors, ...res.headers});
    };
  }
}

/**
 * Sets up the chassis for Lambda. Call it once, in a module your handlers
 * share, and export a handler per function with `http()` or `route()`.
 */
export function createLambdaChassis(config: LambdaConfig = {}) {
  return new LambdaChassis(config);
}
