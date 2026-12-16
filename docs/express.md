# Express

This guide covers running api-chassis as an Express 5 server. Services, validation, hooks, errors, routes and auth payloads work the same on both runtimes and are described in the [README](../README.md).

## Quick start

```sh
npm install api-chassis express drizzle-orm pg
```

**`app.ts`**

```ts
import express from 'express';
import {drizzle} from 'drizzle-orm/node-postgres';
import {Pool} from 'pg';
import {Chassis} from 'api-chassis';

const db = drizzle({
  client: new Pool({connectionString: process.env.DATABASE_URL}),
});

new Chassis({
  app: express(),
  rootDir: import.meta.dirname, // folder containing services/ and micro-services/
  database: {instance: db},
});
```

Create the database with the object form, `drizzle({client})`. Passing the pool directly, `drizzle(pool)`, works in drizzle-orm 0.45, but 1.0 ignores the pool and connects to the default address instead. `database.instance` can also be an async function that returns the database, if its connection details have to be fetched first.

**`services/widgets/model.ts`**

```ts
import {integer, pgTable, serial, text} from 'drizzle-orm/pg-core';

export default pgTable('widgets', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  price: integer('price'),
  ownerId: integer('owner_id'),
});
```

**`services/widgets/service.ts`**

```ts
import {ChassisService} from 'api-chassis';
import type widgets from './model';

export type Widget = typeof widgets.$inferSelect;

export default class Widgets extends ChassisService<Widget> {}
```

api-chassis doesn't create or migrate tables; use [drizzle-kit](https://orm.drizzle.team/docs/kit-overview) or your own migrations. Start the app. The server listens on `PORT` (default `3000`):

```sh
curl -X POST localhost:3000/widgets -H 'content-type: application/json' -d '{"name":"bolt","price":10}'
# {"message":"ok","data":{"id":1,"name":"bolt","price":10,"ownerId":null}}

curl 'localhost:3000/widgets?price[$gt]=5'
# {"message":"ok","data":[{"id":1,"name":"bolt","price":10,"ownerId":null}]}
```

## Finding services

Every entry in `services/` is a service, mounted at `/<name>`:

- A folder, `services/<name>/`, whose service class is the default export of `service.*` or `index.*`. Its optional `model`, `validator` and `hooks` files sit next to it. If `index.*` default-exports a [`defineService` bundle](../README.md#service-bundles), the bundle is used, and the folder's files fill in whatever it leaves out.
- A single file, such as `services/<name>.js`, mounted at `/<name>` without its extension.

Files can be CommonJS, ESM or TypeScript (with a loader such as `tsx`). Startup fails if a service, model, validator, hooks or micro-service file can't be loaded, for example because of a syntax error or a package it imports that's missing. A file that simply doesn't exist is fine, because `model`, `validator` and `hooks` are optional.

## Request routing

| Method   | Path   | Service method                            |
| -------- | ------ | ----------------------------------------- |
| `GET`    | `/`    | `find(query, user, req, res)`             |
| `GET`    | `/:id` | `get(id, query, user, req, res)`          |
| `POST`   | `/`    | `create(body, query, user, req, res)`     |
| `PUT`    | `/:id` | `update(id, body, query, user, req, res)` |
| `PATCH`  | `/:id` | `patch(id, body, query, user, req, res)`  |
| `DELETE` | `/:id` | `remove(id, query, user, req, res)`       |

`req` and `res` are Express's. Query strings use extended parsing, so `?price[$gt]=5` arrives as `{ price: { $gt: '5' } }`. Bodies are parsed as JSON.

Responses are wrapped as `{ "message": "ok", "data": ... }`. Pass `response: { flat: true }` to send `data` on its own, or [your own formats](../README.md#response-and-error-formats). If a service method returns `null` or `undefined`, the response is `400` (`No record found for <id>` when there is an id). A status set with `res.status()` is kept for a successful response, and a service that sends its own response with `res` isn't answered a second time.

`GET /healthz` returns `{ "message": "ok", "status": 200 }`. Unknown routes return `404 { "message": "Not found" }`, or your `errors.format` body.

## Routes

Mount a [route](../README.md#routes) with `chassis.route(method, path, route)`. The path takes Express parameters, which arrive in `ctx.params`. Routes can be added at any time, including after `chassis.ready`, and they take precedence over a service mounted at the same path.

```ts
import express from 'express';
import {Chassis} from 'api-chassis';

declare function searchSkills(text: string): Promise<string[]>;

const chassis = new Chassis({app: express()});

chassis
  .route('get', '/skills', {
    handler: ({query}) => searchSkills(String(query.searchText)),
  })
  .route('post', '/jobs/:jobId/status', {
    handler: ({params, body}) => ({jobId: params.jobId, status: body.status}),
  });
```

## Authentication

```ts
import express from 'express';
import Joi from 'joi';
import {Chassis} from 'api-chassis';

new Chassis({
  app: express(),
  auth: {
    required: true,
    baseURL: process.env.AUTH_URL!,
    payload: Joi.object({sub: Joi.string().required()}).unknown(true),
  },
});
```

Express supports the `'verify'` mode described in the [README](../README.md#authentication). `'authorizer'` mode reads `req.requestContext.authorizer`, which plain Express requests don't have, so with `required: true` every request would get a `401`.

## Queues and sockets

Install what you use: `npm install bullmq ioredis` for queues, `socket.io` for sockets (plus `@socket.io/redis-adapter ioredis` for the Redis adapter) and `ioredis` for `Cache`. If something is missing, api-chassis throws an error naming the package.

```ts
import express from 'express';
import {Chassis, Queue, Socket} from 'api-chassis';

new Chassis({
  app: express(),
  caching: {redisUrl: process.env.REDIS_URL!, keyPrefix: 'widgets:'},
  socket: {
    enable: true,
    socketCorsOrigin: '*',
    redis: {url: process.env.REDIS_URL},
  },
  sentry: {dsn: process.env.SENTRY_DSN!},
});

const emails = new Queue<{to: string}>('emails', process.env.REDIS_URL!);
await emails.add({to: 'a@example.com'});
emails.consume(async job => {
  /* job.data.to ... */
}); // starts a BullMQ Worker and returns it

Socket.emit('widget:created', {id: 1});
Socket.client(socket => socket.on('ping', () => socket.emit('pong')));
```

Queues are built on [BullMQ](https://docs.bullmq.io). The producer and its workers share one Redis connection, which `Queue` creates for you. Call `await emails.close()` on shutdown to close the workers, the queue and that connection.

- `add(data, opts?, jobName?)`: defaults to `removeOnComplete`, `removeOnFail` and `attempts: 1`. The job name defaults to the queue name.
- `consume(processor, opts?)`: workers are rate-limited to 30 jobs per 50 seconds by default. To change the limit, pass `limiter` in the `Queue` options, or in `consume`'s BullMQ `WorkerOptions` (`concurrency`, `limiter`, and so on).
- `emails.queue`: the underlying BullMQ `Queue`.

Queue names get an `_<ENVIRONMENT>` suffix (default `dev`). There's no suffix when `ENVIRONMENT` contains `prod`, unless it also contains `pre`. BullMQ doesn't allow `:` in queue names.

## Logging and lifecycle

HTTP requests are logged through express-winston, and you can customise this with `logger.express`. The `authorization`, `proxy-authorization`, `cookie` and `internaltoken` headers are left out of these logs.

```ts
import express from 'express';
import {Chassis, ChassisEvents, EVENTS} from 'api-chassis';

ChassisEvents.on(EVENTS.SERVICES_REGISTERED, () => {
  /* routes are mounted */
});
ChassisEvents.on(EVENTS.SERVER_STARTED, port => {
  /* listening; port is the actual number, even with PORT=0 */
});

const chassis = new Chassis({app: express()});
await chassis.ready; // services registered and server listening
```

If startup fails, the error is logged as `api-chassis failed to start` and `chassis.ready` rejects.

Pass `listen: false` to register everything without starting the server. `chassis.ready` then resolves once services are registered, and `chassis.app` is ready to hand to something else, such as a test client.

## Configuration reference

| Option           | Description                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------- |
| `app`            | Your Express 5 application (required).                                                                        |
| `rootDir`        | Folder containing `services/` and `micro-services/`. Defaults to the entry script's folder.                   |
| `database`       | `{ instance }`: your Drizzle database, or an async function returning it.                                     |
| `listen`         | `false` registers services without starting the server. Defaults to `true`.                                   |
| `auth`           | `{ required, baseURL, payload? }`. See [Authentication](#authentication).                                     |
| `response`       | `{ flat?, format? }`. See [Response and error formats](../README.md#response-and-error-formats).              |
| `errors`         | `{ classify?, format?, report? }`. See [Response and error formats](../README.md#response-and-error-formats). |
| `express`        | `{ limit }`: JSON body size limit (default `50mb`).                                                           |
| `caching`        | `{ redisUrl, keyPrefix, redisOptions? }` enables `Cache` (install `ioredis`).                                 |
| `socket`         | `{ enable, socketCorsOrigin, redis? }` enables Socket.IO (install `socket.io`).                               |
| `sentry`         | `{ dsn, options? }` initialises Sentry (install `@sentry/node`). `{ sdk }` reports through your own SDK.      |
| `logger.express` | Options passed to express-winston.                                                                            |

| Environment variable | Used for                                                       |
| -------------------- | -------------------------------------------------------------- |
| `PORT`               | HTTP port (default `3000`).                                    |
| `INTERNAL_TOKEN`     | Shared secret for service-to-service calls. Unset disables it. |
| `ENVIRONMENT`        | Queue name suffix.                                             |
| `NODE_ENV=local`     | Console logging.                                               |
