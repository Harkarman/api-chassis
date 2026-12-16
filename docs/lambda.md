# AWS Lambda

This guide covers running api-chassis on AWS Lambda: HTTP functions behind API Gateway, with one function per route or per resource as the Serverless Framework sets them up, plus [SQS workers](#sqs-queues) and [scheduled functions](#scheduled-functions). Services, validation, hooks, errors, routes and auth payloads work the same on both runtimes and are described in the [README](../README.md).

Handlers accept API Gateway proxy events from REST APIs (`http` events in `serverless.yml`, payload format 1.0) and HTTP APIs (`httpApi` events, payload format 2.0).

## Quick start

```sh
npm install api-chassis drizzle-orm pg
```

Express, Socket.IO, BullMQ and ioredis aren't needed. Add `ioredis` if you use `Cache`. In TypeScript, keep `skipLibCheck` on, because api-chassis's types mention these packages.

**`chassis.ts`**: set up once, in a module every handler imports. Lambda runs it once per container.

```ts
import {drizzle} from 'drizzle-orm/node-postgres';
import {Pool} from 'pg';
import {createLambdaChassis} from 'api-chassis';

declare function loadDatabaseConfig(): Promise<{
  host: string;
  user: string;
  password: string;
  database: string;
}>;

export const chassis = createLambdaChassis({
  database: {
    // Called on the first request, so it can fetch secrets first.
    instance: async () =>
      drizzle({client: new Pool({...(await loadDatabaseConfig()), max: 2})}),
  },
  auth: {mode: 'authorizer', required: true},
  cors: {origin: ['https://app.example.com']},
});
```

**`services/widgets/`** holds the same `model`, `service`, `validator` and `hooks` files as on Express, plus an `index` that bundles them with [`defineService`](../README.md#service-bundles).

**`handlers/widgets.ts`**

```ts
import {chassis} from '../chassis';
import widgets from '../services/widgets';

export const handler = chassis.http(widgets);
```

**`serverless.yml`**

```yaml
functions:
  widgets:
    handler: handlers/widgets.handler
    events:
      - http: {path: /widgets, method: get, cors: true}
      - http: {path: /widgets, method: post, cors: true}
      - http: {path: '/widgets/{id}', method: get, cors: true}
      - http: {path: '/widgets/{id}', method: patch, cors: true}
      - http: {path: '/widgets/{id}', method: delete, cors: true}
```

Add your `authorizer` to each event as usual. The chassis reads what it passes on.

## Request routing

`chassis.http(service, options?)` returns a handler for a [service bundle](../README.md#service-bundles), or for a service class on its own when it has no model, validator or hooks. The service method follows the HTTP method and whether the `id` path parameter is present, as on Express:

| Method   | `{id}` | Service method                            |
| -------- | ------ | ----------------------------------------- |
| `GET`    | no     | `find(query, user, req, res)`             |
| `GET`    | yes    | `get(id, query, user, req, res)`          |
| `POST`   | no     | `create(body, query, user, req, res)`     |
| `PUT`    | yes    | `update(id, body, query, user, req, res)` |
| `PATCH`  | yes    | `patch(id, body, query, user, req, res)`  |
| `DELETE` | yes    | `remove(id, query, user, req, res)`       |

Any other combination responds `404`. Options:

- `chassis.http(widgets, 'find')` always runs `find`, for a function bound to a single route.
- `chassis.http(widgets, {idParam: 'widgetId'})` reads the id from `{widgetId}` instead of `{id}`.

Responses are the same as on Express: `{ "message": "ok", "data": ... }` (or just `data` with `response: {flat: true}`, or [your own formats](../README.md#response-and-error-formats)), with `400` when a method returns `null` and the [usual error statuses](../README.md#errors). API Gateway does the routing, so there's no `/healthz` or catch-all 404.

## Routes

Export `chassis.route(route)` for an endpoint that isn't CRUD on a table. `ctx.params` holds the event's path parameters.

```ts
import Joi from 'joi';
import {chassis} from '../chassis';

declare function searchSkills(text: string): Promise<string[]>;

export const handler = chassis.route({
  validate: {query: Joi.object({searchText: Joi.string().required()})},
  handler: ({query}) => searchSkills(query.searchText),
});
```

## The request and response

Services and hooks receive a request object in place of Express's `req`:

| Field                | Contents                                                                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `method`, `path`     | From the event, for both payload formats.                                                                                                                                                                           |
| `originalUrl`, `url` | The path and query string.                                                                                                                                                                                          |
| `headers`            | Lowercased. Repeated headers are joined with `, `, and cookies go in `cookie`.                                                                                                                                      |
| `params`             | The event's path parameters.                                                                                                                                                                                        |
| `query`              | Parsed like Express's extended parser, so `?price[$gt]=5` arrives as `{ price: { $gt: '5' } }`.                                                                                                                     |
| `body`               | The parsed body for `application/json` and `*/*+json`, or with no `Content-Type` when it's a JSON object or array. Otherwise `undefined`, with a warning logged once per content type. Malformed JSON gets a `400`. |
| `rawBody`            | The body as received, base64-decoded. Use it for form posts and webhook signatures.                                                                                                                                 |
| `user`               | Set by auth.                                                                                                                                                                                                        |
| `event`, `context`   | The raw Lambda event and context.                                                                                                                                                                                   |
| `requestContext`     | The event's request context.                                                                                                                                                                                        |

`res` has `status(code)`, `setHeader(name, value)` and `getHeader(name)`. A status or headers set there are used for a successful response:

```ts
import {chassis} from '../chassis';

export const handler = chassis.route({
  handler: ({res}) => {
    res.status(201).setHeader('Location', '/things/1');
    return {id: 1};
  },
});
```

## Authentication

With `auth: {mode: 'authorizer', required: true}`, the chassis trusts the authorizer configured on the API Gateway route and reads its claims from `requestContext.authorizer`:

| Authorizer                  | Claims read from                                               |
| --------------------------- | -------------------------------------------------------------- |
| REST API, Cognito user pool | `authorizer.claims`                                            |
| REST API, Lambda authorizer | the `authorizer` context itself (without `integrationLatency`) |
| HTTP API, JWT               | `authorizer.jwt.claims`                                        |
| HTTP API, Lambda authorizer | `authorizer.lambda`                                            |
| HTTP API, IAM               | `authorizer.iam`                                               |

With `required: true`, an event without claims gets a `401`. With `required: false`, `req.user` is set when there are claims and left unset when there aren't. The claims are checked against `auth.payload` and merged into `req.user`, as described in the [README](../README.md#authentication). `getAuthorizerClaims(authorizer)` is exported if you need the same lookup elsewhere.

REST API Cognito authorizers pass every claim as a string: `exp` arrives as `"1735689600"` and `cognito:groups` as one string. Convert them in the payload schema, for example with `Joi.number()`, which converts strings by default.

`mode: 'verify'` (`{required: true, baseURL}`) also works on Lambda, for functions behind API Gateway routes without an authorizer.

See the [security notes](../README.md#security-notes): in `authorizer` mode, only API Gateway should be allowed to invoke the function.

## CORS

With a Lambda proxy integration, the function has to send the CORS headers itself. `cors: true` in `serverless.yml` only sets up the preflight `OPTIONS` response. Pass `cors` to `createLambdaChassis`:

- `cors: true` allows any origin.
- `cors: {origin: ['https://app.example.com']}` echoes the request's origin when it's in the list, and sends no CORS headers otherwise.
- `cors: {origin: 'https://app.example.com'}` always allows that one origin.
- `credentials: true` adds `Access-Control-Allow-Credentials` and echoes the origin instead of sending `*`.
- `allowHeaders` and `maxAge` set the preflight response's headers.

When a preflight request reaches the function, it gets a `204` with those headers, without running auth or the service.

## Database

`database.instance` can be the Drizzle database itself, or a function returning it (or a promise of it). The function runs on the container's first request rather than at import time, so it can fetch connection details from SSM or Secrets Manager first. If it throws, that request gets a `500` and the next request tries again.

- Create the pool once, in that function, not per request. A Lambda container serves one request at a time, so a small `max` such as `2` is enough. Consider RDS Proxy when many containers share one database.
- Run migrations (drizzle-kit or your own) from your deploy pipeline, not from the function.
- To move an existing `pg` codebase over gradually, give Drizzle the same pool as your existing queries.

## Services and micro-services

`Services.get(name)` finds services registered with this chassis: every bundle passed to `http()`, plus any listed in the `services` option. The name is the bundle's `name`, or the service class's name. To reach a service from a handler that doesn't serve it, list it in `services`:

```ts
import {createLambdaChassis} from 'api-chassis';
import widgets from './services/widgets';
import orders from './services/orders';

export const chassis = createLambdaChassis({services: [widgets, orders]});
```

Two different services with the same name throw when the second is registered.

Micro-service clients come from the definitions in `microServices`, the same classes `micro-services/` files default-export on Express:

```ts
import {createLambdaChassis, MicroServices} from 'api-chassis';

class Billing {
  name = 'billing';
  baseURL = process.env.BILLING_URL!;
  services = ['invoices'];
}

export const chassis = createLambdaChassis({microServices: [Billing]});
const invoices = MicroServices.get('billing', 'invoices');
```

## SQS queues

`chassis.sqs(processor, options?)` returns a handler for an SQS event source. The processor runs once per message. When it throws, the rest of the batch is still processed, and then Lambda retries (see `onFailure` below).

```ts
import Joi from 'joi';
import {chassis} from '../chassis';

declare class RetryableError extends Error {}
declare function processTask(task: {taskId: string}): Promise<void>;

export const handler = chassis.sqs<{taskId: string}>(
  ({body}) => processTask(body),
  {
    validate: Joi.object({taskId: Joi.string().required()}),
    concurrency: 5,
    // Retry only these; log, report and drop anything else.
    shouldRetry: error => error instanceof RetryableError,
  }
);
```

```yaml
functions:
  tasksWorker:
    handler: workers/tasks.handler
    events:
      - sqs:
          arn: ${self:custom.tasksQueueArn}
          batchSize: 10
```

**`onFailure`** decides what happens when messages need a retry, once the batch has been processed:

- **`'throw'`** (the default): the handler throws, and Lambda retries the whole batch. Messages that succeeded run again, so use it with `batchSize: 1` or a processor that can safely repeat work. It needs no settings on the event source.
- **`'return'`**: the handler returns the failed messages as `batchItemFailures`, and only those are retried. **The event source must have `functionResponseType: ReportBatchItemFailures`.** Without it, Lambda ignores the list and deletes the failed messages.

```yaml
- sqs:
    arn: ${self:custom.tasksQueueArn}
    batchSize: 10
    functionResponseType: ReportBatchItemFailures # with onFailure: 'return'
```

The processor receives a message with:

- `body`: parsed as JSON and validated by `validate`. Pass `body: 'text'` to receive the raw text instead.
- `rawBody`, `messageId`, `groupId` (FIFO queues), `receiveCount`, `queue` (the queue's name), `attributes` and `messageAttributes`.
- `record` and `context`: the raw SQS record and the Lambda context.

A body that isn't valid JSON, or fails `validate`, counts as a failed message like any other.

Options:

- **`concurrency`** (default `1`) processes that many messages at once.
- **FIFO queues keep their order.** Messages with the same `MessageGroupId` always run one after another. When one fails and is going to be retried, the rest of its group in the batch is marked failed without running, so the group resumes in order on the retry. Other groups carry on, up to `concurrency` at a time.
- **`shouldRetry(error, message)`** decides whether a failed message is retried. Return `false` to log, report and drop it instead (it's then deleted from the queue). By default every failure is retried, until the queue's redrive policy sends it to the DLQ. If `shouldRetry` throws, the message is retried.

Each failure is logged with its queue, message id, group and receive count, but not its body. Failures are reported through the project's [`errors.classify` and `errors.report`](../README.md#response-and-error-formats), as HTTP errors are, so `report: false` keeps expected failures quiet. If start-up fails (for example, the database factory throws), the handler throws and Lambda retries the whole batch.

## Scheduled functions

`chassis.schedule(handler, options?)` returns a handler for `schedule` events (EventBridge rules or EventBridge Scheduler).

```ts
import Joi from 'joi';
import {chassis} from '../chassis';

declare function refreshToken(name: string): Promise<void>;

export const handler = chassis.schedule<{token_name: string}>(
  input => refreshToken(input.token_name),
  {validate: Joi.object({token_name: Joi.string().required()})}
);
```

```yaml
functions:
  refreshToken:
    handler: workers/refreshToken.handler
    events:
      - schedule:
          rate: rate(45 minutes)
          input:
            token_name: access_token
```

The handler receives the schedule's `input` when it has one. Without one, EventBridge sends a "Scheduled Event", and the handler receives its `detail` (an empty object). The raw event and context are in the second argument. Errors are logged, reported through the project's error hooks and rethrown, so the invocation counts as failed in Lambda's metrics and EventBridge's retries apply.

Both handlers wait for the same once-per-container start-up as HTTP handlers, so `database`, `Services.get()`, `MicroServices` and `Cache` work inside them.

## What's not available on Lambda

- **Socket.IO.** Use API Gateway WebSocket APIs.
- **`Queue` (BullMQ).** Use SQS with [`chassis.sqs`](#sqs-queues).
- **`ChassisEvents`, `listen`, `/healthz`.** There's no server.
- **Finding services on disk.** Bundlers can't follow files found at runtime, so handlers import bundles.

## Logging and Sentry

Each request is logged as one line, `HTTP GET /widgets?price%5B%24gt%5D=5 200 12ms`, without headers. SQS batches log `SQS dev-jobs.fifo 10 messages, 1 to retry, 0 dropped 340ms`, and scheduled runs `SCHEDULE <function name> ok 120ms`. Turn these off with `logger: {requests: false}`.

For Sentry, the recommended Lambda setup is `@sentry/aws-serverless` initialised in an `instrument.js` loaded through `NODE_OPTIONS: --import ./instrument.js`. That gives you tracing and Lambda context on every event. Pass the same package to the chassis, and it reports through it, adding where each error happened (the request, the SQS message or the scheduled function):

```ts
import * as Sentry from '@sentry/aws-serverless';
import {createLambdaChassis} from 'api-chassis';

export const chassis = createLambdaChassis({sentry: {sdk: Sentry}});
```

If you bundle your handlers, mark `@sentry/*` as external and ship it in `node_modules`, so your handlers and `instrument.js` share one copy. See [Sentry](../README.md#sentry) for the details.

Unexpected errors from HTTP, SQS and scheduled handlers are reported, and the queue is flushed before the handler returns, so events aren't lost when Lambda freezes the container.

## Configuration reference

| Option            | Description                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| `database`        | `{ instance }`: your Drizzle database, or an async function returning it.                                     |
| `auth`            | `{ mode: 'authorizer', required, payload? }` or `{ required, baseURL, payload? }`.                            |
| `response`        | `{ flat?, format? }`. See [Response and error formats](../README.md#response-and-error-formats).              |
| `errors`          | `{ classify?, format?, report? }`. See [Response and error formats](../README.md#response-and-error-formats). |
| `cors`            | `true` or `{ origin?, credentials?, allowHeaders?, maxAge? }`. See [CORS](#cors).                             |
| `services`        | Bundles to register up front for `Services.get()`.                                                            |
| `microServices`   | Micro-service definition classes.                                                                             |
| `caching`         | `{ redisUrl, keyPrefix, redisOptions? }` enables `Cache` (install `ioredis`).                                 |
| `sentry`          | `{ sdk }` reports through your Sentry SDK. `{ dsn, options? }` initialises Sentry.                            |
| `logger.requests` | `false` turns off the per-request, per-batch and per-run log lines.                                           |

| Environment variable | Used for                                                       |
| -------------------- | -------------------------------------------------------------- |
| `INTERNAL_TOKEN`     | Shared secret for service-to-service calls. Unset disables it. |
| `NODE_ENV=local`     | Console logging.                                               |
