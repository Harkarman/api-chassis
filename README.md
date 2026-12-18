# api-chassis

Convention-based API framework for Node.js, for Express 5 servers and AWS Lambda behind API Gateway. Describe a resource once (a service class, its Drizzle table, a validator and hooks) and get REST routes with validation, auth, error handling and a consistent response shape.

```text
services/
  widgets/
    service.ts     → find/get/create/update/patch/remove
    model.ts       → Drizzle table
    validator.ts   → per-method request validation (optional)
    hooks.ts       → before/after hooks (optional)
    index.ts       → defineService({...}) bundle (needed on Lambda)
```

On Express the chassis finds these folders on disk and mounts each one at `/<folder-name>`. On Lambda you import a folder's bundle and export a handler for it, one function per route or per resource, as you'd configure them in `serverless.yml`. The service, model, validator and hooks files are the same either way.

## Features

- **Two runtimes, one service layer.** The same auth, hooks, validation, error mapping and response shape on Express and on Lambda (REST API and HTTP API events). On Lambda, SQS workers and scheduled functions get the same start-up, validation and error reporting.
- **PostgreSQL through [Drizzle](https://orm.drizzle.team).** Generic CRUD with query-string filters out of the box. Override any method to use Drizzle's query builder or raw SQL.
- **Validation.** Plug in Joi (or any schema with `validateAsync`) per method. Invalid requests are rejected with `400`.
- **Hooks.** `before` and `after` hooks per method or for `all` methods, with ready-made `disallow`, `externalDisallow` and `loggedIn` hooks.
- **Routes for everything else.** Endpoints that aren't CRUD on a table get the same pipeline through `route()`.
- **Auth.** Verify tokens with your auth service, or trust the API Gateway authorizer (Cognito, JWT or Lambda). Either way an optional schema checks the claims before they become `req.user`.
- **Typed HTTP errors.** Throw `BadRequest`, `Unauthorized`, `NotFound`, etc., and the right status and message are sent.
- **Micro-service clients.** Describe other services and get axios-backed `find/get/create/update/patch/remove` clients.
- **Batteries included.** Redis cache, Sentry and structured winston logging everywhere. BullMQ queues and Socket.IO on Express.
- **CommonJS and ESM.** Ships both builds plus TypeScript declarations. Importing the package doesn't load Express, Socket.IO or BullMQ until you use them, so Lambda functions don't pay for them at cold start.

## Requirements

- Node.js **24** or newer (Lambda's `nodejs24.x` runtime works)
- Express **5**, for the Express runtime only
- `drizzle-orm` (0.45+ or 1.x) and a Postgres driver such as `pg`, for services backed by a table. They're optional peer dependencies: services that don't use a database don't need them.
- Redis, if you use caching, queues or the Socket.IO Redis adapter
- Optional packages for the features you use, not installed for you: `ioredis` (`Cache`, `Queue`), `bullmq` (`Queue`), `socket.io` and `@socket.io/redis-adapter` (sockets)
- A Sentry SDK, version 8 to 11, if you use Sentry: `@sentry/node` or a package built on it, such as `@sentry/aws-serverless`. It's optional and isn't installed for you. See [Sentry](#sentry).

## Getting started

| Runtime                                    | Install                                          |
| ------------------------------------------ | ------------------------------------------------ |
| [Express server](docs/express.md)          | `npm install api-chassis express drizzle-orm pg` |
| [AWS Lambda + API Gateway](docs/lambda.md) | `npm install api-chassis drizzle-orm pg`         |

Each guide has a quick start, how requests are routed, auth setup, what's specific to that runtime and a configuration reference. The rest of this page applies to both.

## Usage

### Service bundles

A folder's parts can be gathered into a bundle with `defineService`. Default-export it from the folder's `index`:

```ts
// services/widgets/index.ts
import {defineService} from 'api-chassis';
import Widgets from './service';
import model from './model';
import WidgetValidator from './validator';
import WidgetHooks from './hooks';

export default defineService({
  name: 'widgets', // the key for Services.get() on Lambda
  service: Widgets,
  model,
  validator: WidgetValidator,
  hooks: WidgetHooks,
});
```

Lambda handlers import bundles, because a bundler can't follow files found on disk at runtime. The Express chassis loads a bundle from a folder's `index` too, and takes anything the bundle leaves out from the folder's `model`, `validator` and `hooks` files. On Express, the folder name is used for the URL and for `Services.get()`.

### Custom service logic

Override any method. The underscore variants (`_find`, `_get`, `_create`, `_update`, `_patch`, `_remove`) call the database adapter directly without the request arguments. `this.model` is the service's table.

```ts
import {ChassisService, NotFound, type Query, type User} from 'api-chassis';
import type widgets from './model';

type Widget = typeof widgets.$inferSelect;

export default class Widgets extends ChassisService<Widget> {
  async find(query: Query = {}, user?: User) {
    return this._find({...query, ownerId: user?.id});
  }

  async remove(id: string) {
    const widget = await this._get(id);
    if (!widget) new NotFound(`Widget ${id} not found`);
    return this._remove(id);
  }
}
```

A service doesn't have to extend `ChassisService` or use a table. Leave a method out of such a class, and its route returns `404`. Set `auth = false` on a service to skip the auth check (see [Authentication](#authentication)).

### Database (Drizzle)

Each `model` file default-exports the service's Drizzle table, and `database.instance` is your Drizzle database, or an async function that returns it (see the [Express](docs/express.md#quick-start) and [Lambda](docs/lambda.md#database) guides).

```ts
// services/orders/model.ts
import {integer, pgTable, serial, text} from 'drizzle-orm/pg-core';

export default pgTable('orders', {
  id: serial('id').primaryKey(),
  total: integer('total').notNull(),
  status: text('status').default('open'),
  customerId: integer('customer_id'),
});
```

```ts
// services/orders/service.ts
import {ChassisService} from 'api-chassis';
import type orders from './model';

export default class Orders extends ChassisService<typeof orders.$inferSelect> {
  pagination = true; // find returns { rows, count } instead of an array
}
```

The generic routes work like this:

- **`find`**: each query key must be a column (by its JS name), or the request gets a `400`. A plain value means equals, and a repeated key (`?id=1&id=2`) means "any of". Operators are `$gt`, `$gte`, `$lt`, `$lte`, `$ne`, `$in`, `$nin`, `$like` and `$ilike`, e.g. `?total[$gte]=20`. `$limit` and `$offset` page through the results, which are ordered by primary key.
- **`:id`**: matches the table's primary key. For a table without a single-column primary key, set `primaryKey = 'slug'` (any column) on the service. Any query string is applied too, so `GET /orders/1?status=open` only matches an open order.
- **Bodies**: keys that aren't columns are ignored, and a body with no column keys gets a `400`.
- **Responses**: `create` returns the new row, or an array of rows when you post an array. `update`, `patch` and `remove` return the affected row, and a missing id gets a `400`.

For anything more complex, such as joins, aggregates or raw SQL, override a method and use `this.db`. `this.toDrizzleQuery(query)` turns the request's query string into a Drizzle `where`, `limit` and `offset`, so custom queries accept the same filters as the generic routes:

```ts
import {ChassisService, type Query} from 'api-chassis';
import {eq, sql} from 'drizzle-orm';
import orders from './model';
import customers from '../customers/model';

export default class Orders extends ChassisService<any> {
  async find(query: Query = {}) {
    const {where, limit, offset} = await this.toDrizzleQuery(query);
    return this.db!.select({
      id: orders.id,
      total: orders.total,
      customer: customers.name,
      lifetime: sql<number>`sum(${orders.total}) over (partition by ${customers.id})`,
    })
      .from(orders)
      .innerJoin(customers, eq(orders.customerId, customers.id))
      .where(where)
      .limit(limit ?? 100)
      .offset(offset ?? 0);
  }
}
```

api-chassis itself only uses the parts of Drizzle that are the same in 0.45 and 1.x: the core `select`, `insert`, `update` and `delete` builders and the basic operators. It doesn't use the relational query API (`db.query`), which 1.0 changes. CI runs the tests on both versions.

### Validation

`validator.*` default-exports a class whose methods are named after the service methods. Each returns a schema with `validateAsync`, such as Joi. `find`, `get` and `remove` validate the query string. `create`, `update` and `patch` validate the body.

```ts
import Joi from 'joi';

export default class WidgetValidator {
  create = () =>
    Joi.object({name: Joi.string().required(), price: Joi.number()});
  patch = () => Joi.object({name: Joi.string(), price: Joi.number()});
}
```

A failed validation responds `400` with Joi's message. Otherwise the service receives the validated value, with the schema's defaults and conversions applied (for example `?limit=5` arrives as the number `5` with `Joi.number()`).

### Hooks

`hooks.*` default-exports a class with arrays of hook functions. You can key them by method (`find`, `get`, `create`, `update`, `patch`, `remove`) or use `all`.

- **Before hooks** go in `before`. Top-level keys also run before the method.
- **After hooks** go in `after`.

Each hook receives the method's arguments (as in the route table), followed by the previous hook's return value. After hooks also receive the result just before that. To stop a request, throw an error (or construct one; see [Errors](#errors)). When an after hook returns a value, that value replaces a non-array result.

```ts
import {disallow, loggedIn} from 'api-chassis';

export default class WidgetHooks {
  before = {
    all: [loggedIn], // 401 unless req.user is set
    remove: [disallow], // DELETE /widgets/:id → 404
  };
  after = {
    get: [
      (...args: any[]) => ({...args[args.length - 2], fetchedAt: Date.now()}),
    ],
  };
}
```

Built-in hooks:

- `disallow`: always responds `404`.
- `externalDisallow`: `404` unless the request carries the internal token (see [Security notes](#security-notes)).
- `loggedIn`: `401` unless `req.user` is set.

To find the request inside your own hook, use `findRequest(args)`. Its position in the arguments depends on the method and the hook type. On Express it's Express's `req`. On Lambda it's a request object with the same `method`, `headers`, `params`, `query`, `body`, `originalUrl` and `user` fields, plus the raw `event` (see [the Lambda guide](docs/lambda.md#the-request-and-response)).

### Errors

Constructing one of these error classes **throws immediately**. `new NotFound('...')` is a complete statement, so you don't need to write `throw`. What gets thrown is an `HttpError`: a real `Error` with a stack trace, a `status` and a `message`. Use `isHttpError(error)` to recognise one in a `catch`:

| Class             | Status |
| ----------------- | ------ |
| `NoContent`       | 204    |
| `BadRequest`      | 400    |
| `Unauthorized`    | 401    |
| `PaymentRequired` | 402    |
| `Forbidden`       | 403    |
| `NotFound`        | 404    |
| `InternalServer`  | 500    |

If you throw any other object with a numeric `status`, that status and its `message` are used. Any other `Error`, or an object with no valid status, becomes `500 Something went wrong`. Unexpected errors are logged and sent to Sentry. To change statuses, messages, bodies or reporting, see [Response and error formats](#response-and-error-formats). When an error is logged, the request body is included, minus `token`, `error` and `password`. Set `ignoreErrorBodyKeys` on a service to change that list.

### Response and error formats

By default, successful responses are `{ "message": "ok", "data": ... }` and errors are `{ "message": ... }`, with the statuses described above. A project with its own response contract, or its own error classes, can change both through `response.format` and `errors`. These go in the project's config, the same on Express and Lambda:

```ts
import {createLambdaChassis, type IErrors, type IResponse} from 'api-chassis';

declare class AppError extends Error {
  statusCode: number;
  suppressAlert: boolean;
  errPayload?: object;
}
declare class ExpectedError extends AppError {}

const response: IResponse = {
  format: ({data, status}) => ({status, message: 'success', payload: data}),
};

const errors: IErrors = {
  // Return the fields to change, or nothing to keep the chassis's decision.
  classify(error) {
    if (error instanceof AppError) {
      return {
        status: error.statusCode,
        report: !error.suppressAlert,
        message:
          error instanceof ExpectedError
            ? error.message
            : 'Something went wrong',
      };
    }
  },
  format: ({status, message, error}) => ({
    status,
    errorMsg: message,
    payload: error instanceof ExpectedError ? (error.errPayload ?? {}) : {},
  }),
};

export const chassis = createLambdaChassis({response, errors});
```

- **`response.format({data, status, req, res})`** builds every successful body. `status` is the status about to be sent, including one the service set with `res.status()`. When it's set, `flat` is ignored. If it throws, the request is answered as an error.
- **`errors.classify(error, defaults)`** gets the chassis's own decision, `{status, message, report}`, and returns the fields to change. `message` is what the client sees, and `report` decides whether the error is reported.
- **`errors.format({status, message, report, error, req})`** builds every error body.
- **`errors.report(info)`** replaces `Sentry.captureException` for errors with `report: true`.

Every error goes through these hooks, including the ones the chassis raises itself: a failed validation, a `401` from auth, a method the service doesn't have, a `null` result, a malformed JSON body on Lambda, start-up failures on Lambda and Express's catch-all `404`. Each hook is optional. A hook that throws is logged and the default is used instead, so a bug in a formatter can't stop errors from being answered.

### Routes

Endpoints that aren't CRUD on a table, such as a search that calls another API, can be written as routes. A route goes through the same auth, hooks, validation and error handling as a service method:

```ts
import Joi from 'joi';
import {loggedIn, type RouteDefinition} from 'api-chassis';

declare function searchSkills(text: string): Promise<string[]>;

export const getSkills: RouteDefinition = {
  validate: {
    query: Joi.object({searchText: Joi.string().required()}),
  },
  before: [loggedIn],
  handler: async ({query, user}) => searchSkills(query.searchText),
};
```

Mount it with `chassis.route('get', '/skills', getSkills)` on [Express](docs/express.md#routes), or export `chassis.route(getSkills)` as a [Lambda handler](docs/lambda.md#routes).

- `validate` takes schemas for `params`, `query` and `body`. They run after the before hooks, and the handler receives the validated values.
- `handler` receives `{params, query, body, user, req, res}`. Its return value is sent as `data`, or `null` when it returns nothing.
- `before` hooks are called with `(ctx, req, res, previousHookResult)` and `after` hooks with `(ctx, req, res, result, previousHookResult)`. An after hook's return value replaces the result.
- `auth: false` skips the auth check, like `auth = false` on a service.
- `ignoreErrorBodyKeys` works as on services.

### Accessing services and micro-services

```ts
import {Services, MicroServices} from 'api-chassis';

const widgets = Services.get('widgets');
const invoices = MicroServices.get('billing', 'invoices');
```

For typed access, augment the registries:

```ts
declare module 'api-chassis' {
  interface ServiceTypes {
    widgets: import('./services/widgets/service').default;
  }
}
```

### Micro-service clients

A micro-service definition is a class that describes a remote api-chassis-style service. On Express, each file in `micro-services/` default-exports one. On Lambda, pass the classes in the `microServices` option.

```ts
// micro-services/billing.ts
export default class Billing {
  name = 'billing';
  baseURL = process.env.BILLING_URL!;
  services = ['invoices', 'payments'];
  config = {timeout: 5000}; // axios config (optional)
}
```

```ts
const invoices = MicroServices.get('billing', 'invoices');
await invoices.find({status: 'open'});
await invoices.create({amount: 100});
await invoices.get(id, {}, {execption: {handle: true, defaultValue: null}}); // log and return default instead of throwing
invoices.call; // the underlying axios instance
```

When `INTERNAL_TOKEN` is set, requests send it in the `internaltoken` header, along with any headers in `config`. The `data` envelope is unwrapped from responses. Remote `400`, `401`, `403` and `404` errors are re-thrown as an `HttpError` with the same status and message. Anything else, including network errors, becomes `500`.

### Authentication

There are two ways to authenticate, chosen with `auth.mode`:

- **`'verify'`** (the default): every request needs an `Authorization` header, which is forwarded to `POST <baseURL>/verify` on your auth service. Any non-2xx response rejects the request (a `401` from the auth service stays a `401`). The token's decoded payload then becomes the user. This works on Express and on Lambda.
- **`'authorizer'`**: trusts the API Gateway authorizer, which has already checked the token, and reads the user from its claims. Lambda only. See [the Lambda guide](docs/lambda.md#authentication) for which claims are read.

```ts
import Joi from 'joi';
import type {IAuth} from 'api-chassis';

const verify: IAuth = {
  required: true,
  baseURL: process.env.AUTH_URL!,
  // Optional: the claims a token's payload must carry.
  payload: Joi.object({
    sub: Joi.string().required(),
    tenant: Joi.string().required(),
  }).unknown(true),
};

const authorizer: IAuth = {mode: 'authorizer', required: true};
```

Either way, the claims are checked against `payload`, which can be any schema with a Joi-style `validateAsync`. Claims that don't match get a `401`. The validated value, with the schema's defaults and renames applied, is merged into `req.user`. Without `payload`, the whole payload becomes `req.user`.

Services with `auth = false` and routes with `auth: false` skip the check, and so do requests carrying the correct internal token.

### Cache and logging

Install `ioredis` and pass `caching: {redisUrl, keyPrefix}` to either runtime to enable `Cache`:

```ts
import {Cache} from 'api-chassis';

await Cache.set('key', {any: 'json'}, 600); // TTL in seconds (default 600)
await Cache.get('key');
await Cache.delete('key');
```

`Logger.info/warn/error/debug` write structured JSON through winston, with a timestamp. Errors, wherever they are in what you log, are written with their stack, causes and simple properties such as `code`. Objects attached to an error, such as an axios error's request config, are left out because they can hold credentials. Set `NODE_ENV=local` or call `Logger.enableLogger()` to print to the console instead. Each runtime also logs one line per request (see its guide).

### Sentry

Errors with `report: true` (see [Response and error formats](#response-and-error-formats)) are sent to Sentry, unless the project's `errors.report` handles them instead. Each event carries an `api-chassis` context and a `chassis.trigger` tag saying where it happened:

| Trigger    | Context                                                                                                           |
| ---------- | ----------------------------------------------------------------------------------------------------------------- |
| `http`     | `method`, `path`, `requestId` (API Gateway's, or `x-request-id`), `awsRequestId`, `functionName`                  |
| `sqs`      | `queue`, `messageId`, `groupId`, `receiveCount`, `outcome` (`retry` or `dropped`), `awsRequestId`, `functionName` |
| `schedule` | `functionName`, `awsRequestId`                                                                                    |

Request bodies, query strings and headers aren't sent. `captureError(error, context?)` reports an error the same way from your own code.

There are two ways to set Sentry up:

- **Let api-chassis do it:** install `@sentry/node` and pass `sentry: {dsn, options?}`.
- **Set it up yourself,** before api-chassis loads, for example in an `instrument.js` loaded with `node --import`. Do this to get Sentry's tracing of HTTP, Postgres and AWS SDK calls, which only works when Sentry starts first, or to use `@sentry/aws-serverless` on Lambda. Then pass your Sentry to api-chassis as `sentry.sdk`, and it reports through that:

  ```ts
  import * as Sentry from '@sentry/aws-serverless';
  import {createLambdaChassis} from 'api-chassis';

  export const chassis = createLambdaChassis({sentry: {sdk: Sentry}});
  ```

`sentry.sdk` works the same on Express, with any SDK version from 8 to 11, and `@sentry/node` doesn't have to be installed separately. If you pass a `dsn` as well, api-chassis initialises that SDK unless you already have.

Without `sentry.sdk`, api-chassis looks for an initialised `@sentry/node`. That only works when it finds the same version you initialised, because Sentry keeps each version separate. If it doesn't, it logs `Sentry was initialised with SDK version <version>, but api-chassis loaded @sentry/node <version>`, because its reports would otherwise go nowhere. Passing `sentry.sdk` fixes that.

On Lambda, queued events are flushed before each handler returns, so they aren't lost when the container freezes.

## Security notes

- **`INTERNAL_TOKEN` is a bypass key.** Any request whose `internaltoken` header matches it skips authentication and `externalDisallow`, so use a long random value and keep it secret. When it isn't set, there's no bypass at all, and the Express chassis logs a warning at startup if `auth.required` is on.
- api-chassis reads the JWT payload to fill `req.user` and to check it against `auth.payload`, but it never checks the token's signature itself. It only does this after your auth service's `/verify` endpoint has accepted the token, so that endpoint must do the real verification.
- **`mode: 'authorizer'` trusts the event's `requestContext.authorizer`.** API Gateway sets it after the authorizer has checked the token, but anyone allowed to invoke the function directly (`lambda:InvokeFunction`) can write their own. Only let API Gateway invoke these functions.

## Development

```sh
npm test                                   # builds, then runs unit and integration tests
REDIS_URL=redis://localhost:6379 npm test  # also runs the BullMQ tests
DATABASE_URL=postgres://... npm test       # also runs the Postgres tests against a real server
```

Without `DATABASE_URL`, the Postgres tests run against an in-memory Postgres ([PGlite](https://pglite.dev)). The integration tests start the Express apps in `test/fixtures` as separate Node processes and call the Lambda handlers with API Gateway events, against both the CommonJS and ESM builds. On every push and pull request, CI runs formatting, type-checking, lint and the full test suite, with Redis and Postgres services. It runs everything on Node 24 and 26, each with the locked drizzle-orm version and with the upcoming 1.0.

## Releasing

Releases go to npm through the [Release workflow](.github/workflows/release.yml) and npm's staged publishing:

1. Move the changes under `## Unreleased` in [CHANGELOG.md](CHANGELOG.md) to a new version heading, and commit.
2. Run `npm version patch` (or `minor`/`major`). It bumps `package.json`, commits and creates the `vX.Y.Z` tag.
3. Run `git push --follow-tags`.
4. On GitHub, publish a release from the new tag, using the CHANGELOG section as the notes.
5. When the workflow finishes, approve the staged version on npmjs.com (_Staged Packages_), or run `npm stage approve <stage-id>`. Approval needs your 2FA, and the version only goes live then.

The workflow runs the full CI suite, checks that the tag matches `package.json`, builds the package and stages it with provenance. It authenticates with npm trusted publishing, so no npm token is stored in the repo. Its trusted publisher is only allowed to stage, never publish directly, so a compromised workflow can't release anything without your approval. Versions with a prerelease suffix, such as `0.2.0-rc.1`, are staged under the `next` tag instead of `latest`.

## License

[MIT](LICENSE) © 2026 Harkarman Singh
