# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is below 1.0.0, minor releases may contain breaking changes.

## 0.4.0 - 2026-12-18

### Changed

- **`chassis.sqs()` now throws by default when a message should be retried**, so Lambda retries the batch whatever the event source's settings. Before, it returned `batchItemFailures`, which Lambda ignores unless the event source has `functionResponseType: ReportBatchItemFailures`, silently deleting the failed messages. The new `onFailure: 'throw' | 'return'` option replaces `partialFailures`. If you have that setting, pass `onFailure: 'return'` to keep retrying only the failed messages.
- **`bullmq`, `ioredis`, `socket.io` and `@socket.io/redis-adapter` are now optional peer dependencies**, so Lambda projects don't install them. Projects that use `Queue`, `Cache` or sockets need to install them; using one without its package throws an error naming it.
- On Lambda, a JSON object or array sent without a `Content-Type` is parsed. Bodies that aren't parsed log a warning, once per content type, instead of silently arriving as `undefined`.

### Fixed

- Logged errors were written as `{}`. They now include the name, message, stack, causes and simple properties such as `code`.
- Log lines have a `timestamp`, which was configured but never written.

### Security

- Errors from micro-service clients were logged with the request's axios config, including its headers. Objects attached to errors are no longer logged.

## 0.3.0 - 2026-12-16

### Added

- `sentry.sdk`: pass your own Sentry, such as `@sentry/aws-serverless`, and api-chassis reports and flushes through it. There's no need to add `@sentry/node` at a matching version any more.

### Changed

- **`@sentry/node` is now an optional peer dependency**, so it isn't installed automatically. Projects that pass `sentry: {dsn}` without `sentry.sdk` need to install it themselves; start-up fails with an error saying so when it's missing.
- `@sentry/node` is only loaded when Sentry is used, which shortens Lambda cold starts.
- `sentry.dsn` is optional in the types.

## 0.2.0 - 2026-12-16

### Added

- AWS Lambda support behind API Gateway (REST API and HTTP API events): `createLambdaChassis(config)` with `chassis.http(service, options?)` and `chassis.route(route)` handlers. They run the same auth, hooks, validation, error mapping and response shape as Express. Includes CORS headers and preflight responses, a once-per-container start-up that retries after a failure, Sentry flushing before the handler returns, and a per-request log line. See [docs/lambda.md](docs/lambda.md).
- `auth.mode: 'authorizer'`, which reads the user from the API Gateway authorizer's claims (Cognito, JWT, Lambda or IAM authorizers) and checks them against `auth.payload`. The existing `/verify` flow is `mode: 'verify'`, still the default. `getAuthorizerClaims` is exported.
- `defineService({service, model?, validator?, hooks?, name?})` bundles. A folder's `index` can default-export one; the Express chassis fills in any missing parts from the folder's files.
- Routes for endpoints that aren't CRUD on a table: `chassis.route(method, path, route)` on Express and `chassis.route(route)` on Lambda, with `validate`, `before`/`after` hooks and `auth: false`.
- `database.instance` can be an async function returning the Drizzle database, for connection details fetched at start-up.
- `listen: false` registers services without starting the Express server.
- SQS and scheduled Lambda handlers: `chassis.sqs(processor, options?)` processes each message with JSON parsing, validation, `concurrency`, FIFO ordering per message group and partial batch failures (`batchItemFailures`), with `shouldRetry` to drop errors that aren't worth retrying. `chassis.schedule(handler, options?)` unwraps EventBridge scheduled events, validates the input and reports and rethrows failures. Both report through the project's error hooks.
- Sentry events from api-chassis carry an `api-chassis` context and a `chassis.trigger` tag: the method, path and request ids for HTTP, the queue, message id, group, receive count and outcome for SQS, and the function for scheduled runs. Bodies, query strings and headers aren't sent. `captureError(error, context?)` is exported.
- Configurable response and error formats, set in the project's config on both runtimes: `response.format` builds successful bodies, and `errors.classify`, `errors.format` and `errors.report` decide an error's status, client message, body and reporting. Errors the chassis raises itself go through them too. Without them, responses are unchanged.
- `Cache.connect(options)`, `initSentry` and `flushSentry`.

### Changed

- Node.js 24 is now the minimum (Lambda's `nodejs24.x` runtime). CI tests on Node 24 and 26.
- Importing api-chassis no longer loads Express, express-winston, Socket.IO, BullMQ or ioredis. They're loaded on first use, which also means Express no longer has to be installed for Lambda-only projects. `express` is now an optional peer dependency.
- The Express chassis no longer tries to respond when a service has already sent its own response with `res`.
- `response.flat` is optional in the types.
- **`@sentry/node` is now a peer dependency** (8 to 11) instead of a dependency, so api-chassis reports through the project's own Sentry SDK. Projects that initialise Sentry themselves should depend on `@sentry/node` at the same version; api-chassis warns when it loaded a different version from the one that was initialised.
- api-chassis no longer initialises Sentry when the project already has, and ignores its `sentry` option then.
- `qs` is a dependency, for parsing query strings on Lambda.
- The README covers both runtimes. Runtime-specific setup moved to [docs/express.md](docs/express.md) and [docs/lambda.md](docs/lambda.md).

## 0.1.1 - 2026-10-30

### Documentation

- The README covers running the tests against Postgres and how releases are published.

## 0.1.0 - 2026-10-30

First release of api-chassis.

### Added

- File-system service registration: each folder (or single file) in `services/` becomes a REST resource with `find`, `get`, `create`, `update`, `patch` and `remove` routes.
- `ChassisService`, backed by PostgreSQL through Drizzle. It works with drizzle-orm 0.45 and 1.x, because it only uses the core query builders. Query strings support column filters, the `$gt`, `$gte`, `$lt`, `$lte`, `$ne`, `$in`, `$nin`, `$like` and `$ilike` operators, `$limit` and `$offset`, plus optional `{rows, count}` pagination and a `primaryKey` override.
- `this.db` and `this.toDrizzleQuery(query)` for custom Postgres queries (joins, aggregates, raw SQL) that accept the same query strings as the generic routes.
- Per-method validation with Joi-style schemas. The validated value, with defaults and conversions applied, is what the service receives.
- `before`, `after` and `all` hooks, with the built-in `disallow`, `externalDisallow` and `loggedIn` hooks and a `findRequest` helper.
- `HttpError` and the `BadRequest`, `Unauthorized`, `PaymentRequired`, `Forbidden`, `NotFound`, `NoContent` and `InternalServer` classes, plus `isHttpError`.
- Micro-service clients declared in `micro-services/`, built on axios.
- Token authentication through an external `/verify` endpoint, with an optional `auth.payload` schema that the token's claims must match. The validated payload becomes `req.user`.
- Redis cache, BullMQ queues (`Queue.add`, `Queue.consume`, `Queue.close`), Socket.IO with an optional Redis adapter, Sentry, winston logging, `/healthz` and a JSON 404.
- `Chassis.ready`, which resolves once the server is listening, and a `SERVER_STARTED` event carrying the actual port.
- CommonJS and ESM builds with TypeScript declarations. Requires Node.js 26 or newer and Express 5.

### Security

- Internal service-to-service requests are only trusted when `INTERNAL_TOKEN` is set. There's no default token, and the comparison is constant-time.
- `Authorization`, `Proxy-Authorization`, `Cookie` and `internaltoken` headers are left out of request logs.
- JWT payloads are only read after the auth service's `/verify` endpoint has accepted the token.
- A service, model, validator or hooks file that fails to load stops startup with a logged error, rather than being silently skipped.
