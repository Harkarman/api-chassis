# AWS Lambda

This guide covers running api-chassis on AWS Lambda behind API Gateway, with one function per route or per resource, as the Serverless Framework sets them up. Services, validation, hooks, errors, routes and auth payloads work the same on both runtimes and are described in the [README](../README.md).

Handlers accept API Gateway proxy events from REST APIs (`http` events in `serverless.yml`, payload format 1.0) and HTTP APIs (`httpApi` events, payload format 2.0).

## Quick start

```sh
npm install api-chassis drizzle-orm pg
```

Express isn't needed. Importing api-chassis doesn't load Express, Socket.IO or BullMQ.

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

| Field                | Contents                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `method`, `path`     | From the event, for both payload formats.                                                                  |
| `originalUrl`, `url` | The path and query string.                                                                                 |
| `headers`            | Lowercased. Repeated headers are joined with `, `, and cookies go in `cookie`.                             |
| `params`             | The event's path parameters.                                                                               |
| `query`              | Parsed like Express's extended parser, so `?price[$gt]=5` arrives as `{ price: { $gt: '5' } }`.            |
| `body`               | The parsed body for `application/json` and `*/*+json`, otherwise `undefined`. Malformed JSON gets a `400`. |
| `rawBody`            | The body as received, base64-decoded. Use it for form posts and webhook signatures.                        |
| `user`               | Set by auth.                                                                                               |
| `event`, `context`   | The raw Lambda event and context.                                                                          |
| `requestContext`     | The event's request context.                                                                               |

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

## What's not available on Lambda

- **Socket.IO.** Use API Gateway WebSocket APIs.
- **`Queue` workers.** Use SQS with a separate function.
- **`ChassisEvents`, `listen`, `/healthz`.** There's no server.
- **Finding services on disk.** Bundlers can't follow files found at runtime, so handlers import bundles.

## Logging and Sentry

Each request is logged as one line, `HTTP GET /widgets?price%5B%24gt%5D=5 200 12ms`, without headers. Turn it off with `logger: {requests: false}`.

With `sentry` set, or Sentry initialised by your own `--import ./instrument.js`, unexpected errors are reported and the queue is flushed before the handler returns, so events aren't lost when Lambda freezes the container.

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
| `caching`         | `{ redisUrl, keyPrefix, redisOptions? }` enables `Cache`.                                                     |
| `sentry`          | `{ dsn, options? }` initialises Sentry.                                                                       |
| `logger.requests` | `false` turns off the per-request log line.                                                                   |

| Environment variable | Used for                                                       |
| -------------------- | -------------------------------------------------------------- |
| `INTERNAL_TOKEN`     | Shared secret for service-to-service calls. Unset disables it. |
| `NODE_ENV=local`     | Console logging.                                               |
