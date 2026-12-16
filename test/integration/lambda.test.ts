import http from 'node:http';
import type {AddressInfo} from 'node:net';
import {createRequire} from 'node:module';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {pathToFileURL} from 'node:url';
import {fakeJwt, FIXTURES, type Format} from '../helpers/start-app';

const DIST = path.join(import.meta.dirname, '..', '..', 'dist');

/** The built package, so both bundles are tested as consumers load them. */
async function loadBuild(format: Format): Promise<typeof import('../../src')> {
  return format === 'esm'
    ? import(path.join(DIST, 'index.js'))
    : createRequire(import.meta.url)(path.join(DIST, 'index.cjs'));
}

/** Loads a JavaScript fixture (untyped). */
const fixture = (name: string): Promise<any> =>
  import(pathToFileURL(path.join(FIXTURES, name)).href);

interface EventInit {
  pathParameters?: Record<string, string>;
  query?: Record<string, string[]>;
  body?: unknown;
  headers?: Record<string, string>;
  authorizer?: unknown;
}

/** A REST API (payload 1.0) proxy event. */
function restEvent(method: string, eventPath: string, init: EventInit = {}) {
  return {
    httpMethod: method,
    path: eventPath,
    pathParameters: init.pathParameters ?? null,
    headers: {'content-type': 'application/json', ...init.headers},
    multiValueHeaders: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: init.query ?? null,
    body: init.body === undefined ? null : JSON.stringify(init.body),
    isBase64Encoded: false,
    requestContext: init.authorizer ? {authorizer: init.authorizer} : {},
  };
}

/** An HTTP API (payload 2.0) proxy event. */
function httpApiEvent(
  method: string,
  rawPath: string,
  init: EventInit & {rawQueryString?: string} = {}
) {
  return {
    version: '2.0',
    rawPath,
    rawQueryString: init.rawQueryString ?? '',
    pathParameters: init.pathParameters,
    headers: {'content-type': 'application/json', ...init.headers},
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    isBase64Encoded: false,
    requestContext: {
      http: {method},
      ...(init.authorizer ? {authorizer: init.authorizer} : {}),
    },
  };
}

/** An SQS event; give a group id to make it a FIFO message. */
function sqsEvent(messages: {id: string; body: unknown; group?: string}[]) {
  return {
    Records: messages.map(({id, body, group}) => ({
      messageId: id,
      receiptHandle: `rh-${id}`,
      body: typeof body === 'string' ? body : JSON.stringify(body),
      attributes: {
        ApproximateReceiveCount: '1',
        ...(group ? {MessageGroupId: group} : {}),
      },
      messageAttributes: {},
      eventSourceARN: 'arn:aws:sqs:ap-south-1:123456789012:dev-jobs.fifo',
    })),
  };
}

const failures = (result: {batchItemFailures: {itemIdentifier: string}[]}) =>
  result.batchItemFailures.map(f => f.itemIdentifier);

const json = (result: {body: string}) =>
  result.body ? JSON.parse(result.body) : undefined;

describe.each<Format>(['cjs', 'esm'])('lambda (%s build)', format => {
  let chassis: typeof import('../../src');
  let fixtures: any;
  beforeAll(async () => {
    chassis = await loadBuild(format);
    fixtures = await fixture('lambda/bundles.mjs');
  });

  describe('services', () => {
    let widgets: (event: any) => Promise<any>;
    let lambda: ReturnType<typeof chassis.createLambdaChassis>;
    let factoryCalls = 0;
    beforeAll(() => {
      lambda = chassis.createLambdaChassis({
        database: {
          instance: async () => {
            factoryCalls++;
            return fixtures.createDatabase();
          },
        },
        services: [fixtures.boom],
        logger: {requests: false},
      });
      widgets = lambda.http(fixtures.widgets);
    });

    it('runs CRUD on a Drizzle table from an async database factory', async () => {
      const created = await widgets(
        restEvent('POST', '/widgets', {body: {name: 'bolt', price: '10'}})
      );
      expect(created.statusCode).toBe(200);
      expect(created.headers['content-type']).toMatch(/application\/json/);
      const {data} = json(created);
      // The validator converted the price and marked the row.
      expect(data).toMatchObject({name: 'bolt', price: 10, validated: true});

      const id = String(data.id);
      const got = await widgets(
        restEvent('GET', `/widgets/${id}`, {pathParameters: {id}})
      );
      // After hooks still run.
      expect(json(got).data).toMatchObject({name: 'bolt', hooked: true});

      const patched = await widgets(
        restEvent('PATCH', `/widgets/${id}`, {
          pathParameters: {id},
          body: {price: 20},
        })
      );
      expect(json(patched).data.price).toBe(20);

      const removed = await widgets(
        restEvent('DELETE', `/widgets/${id}`, {pathParameters: {id}})
      );
      expect(json(removed).data.id).toBe(data.id);
      expect(factoryCalls).toBe(1);
    });

    it('rejects invalid bodies with 400', async () => {
      const res = await widgets(restEvent('POST', '/widgets', {body: {}}));
      expect(res.statusCode).toBe(400);
      expect(json(res).message).toMatch(/name/);
    });

    it('filters with nested query strings from either payload format', async () => {
      await widgets(
        restEvent('POST', '/widgets', {body: {name: 'big', price: 100}})
      );
      const rest = await widgets(
        restEvent('GET', '/widgets', {query: {'price[$gt]': ['50']}})
      );
      expect(json(rest).data.map((w: any) => w.name)).toEqual(['big']);

      const httpApi = await widgets(
        httpApiEvent('GET', '/widgets', {rawQueryString: 'price[$gt]=50'})
      );
      expect(json(httpApi).data.map((w: any) => w.name)).toEqual(['big']);
    });

    it('responds 400 for a missing record and 404 for unrouted methods', async () => {
      const missing = await widgets(
        restEvent('GET', '/widgets/999', {pathParameters: {id: '999'}})
      );
      expect(missing.statusCode).toBe(400);
      expect(json(missing).message).toBe('No record found for 999');

      const unrouted = await widgets(
        restEvent('POST', '/widgets/1', {pathParameters: {id: '1'}})
      );
      expect(unrouted.statusCode).toBe(404);
    });

    it('rejects malformed JSON with 400', async () => {
      const res = await widgets({
        ...restEvent('POST', '/widgets'),
        body: '{nope',
      });
      expect(res.statusCode).toBe(400);
      expect(json(res).message).toBe('Invalid JSON body');
    });

    it('maps thrown errors to statuses and runs before hooks', async () => {
      const boom = lambda.http(fixtures.boom);
      expect((await boom(restEvent('GET', '/boom'))).statusCode).toBe(500);
      const internal = await boom(
        restEvent('GET', '/boom/1', {pathParameters: {id: '1'}})
      );
      expect(internal.statusCode).toBe(500);
      expect(json(internal)).toEqual({message: 'Something went wrong'});
      expect(
        (await boom(restEvent('POST', '/boom', {body: {}}))).statusCode
      ).toBe(400);
      const conflict = await boom(
        restEvent('PUT', '/boom/1', {pathParameters: {id: '1'}, body: {}})
      );
      expect(conflict.statusCode).toBe(409);
      // disallow
      const removed = await boom(
        restEvent('DELETE', '/boom/1', {pathParameters: {id: '1'}})
      );
      expect(removed.statusCode).toBe(404);
    });

    it('pins a method and reads a custom id parameter', async () => {
      const list = lambda.http(fixtures.widgets, 'find');
      const res = await list(restEvent('POST', '/anything'));
      expect(Array.isArray(json(res).data)).toBe(true);

      const byName = lambda.http(fixtures.widgets, {idParam: 'widgetId'});
      const first = json(res).data[0];
      const got = await byName(
        restEvent('GET', `/w/${first.id}`, {
          pathParameters: {widgetId: String(first.id)},
        })
      );
      expect(json(got).data.id).toBe(first.id);
    });

    it('registers services for Services.get()', () => {
      expect(chassis.Services.get('widgets')).toBeInstanceOf(
        fixtures.widgets.service
      );
      // Pre-registered through `services`, never served here.
      expect(chassis.Services.get('boom')).toBeDefined();
    });

    it('refuses two different services under one name', () => {
      expect(() =>
        lambda.http(
          chassis.defineService({name: 'widgets', service: fixtures.Open})
        )
      ).toThrow(/Two services are named "widgets"/);
    });
  });

  describe('routes', () => {
    let lambda: ReturnType<typeof chassis.createLambdaChassis>;
    beforeAll(() => {
      lambda = chassis.createLambdaChassis({
        auth: {mode: 'authorizer', required: false},
        logger: {requests: false},
      });
    });

    it('validates input and passes the validated values on', async () => {
      const search = lambda.route({
        validate: {
          query: {
            async validateAsync(query: any) {
              if (!query.searchText)
                throw new Error('"searchText" is required');
              return {...query, limit: Number(query.limit ?? 10)};
            },
          },
        },
        handler: ({query}) => ({query}),
      });
      const bad = await search(restEvent('GET', '/skills'));
      expect(bad.statusCode).toBe(400);
      expect(json(bad).message).toMatch(/searchText/);

      const ok = await search(
        restEvent('GET', '/skills', {query: {searchText: ['js'], limit: ['5']}})
      );
      expect(json(ok)).toEqual({
        message: 'ok',
        data: {query: {searchText: 'js', limit: 5}},
      });
    });

    it('runs before and after hooks', async () => {
      const me = lambda.route({
        before: [chassis.loggedIn],
        after: [
          (ctx: any, req: any, res: any, result: any) => ({
            ...result,
            after: true,
          }),
        ],
        handler: ({user}) => ({sub: user.sub}),
      });
      expect((await me(restEvent('GET', '/me'))).statusCode).toBe(401);
      const res = await me(
        restEvent('GET', '/me', {authorizer: {claims: {sub: 'u1'}}})
      );
      expect(json(res).data).toEqual({sub: 'u1', after: true});
    });

    it('keeps a status and headers set on res', async () => {
      const create = lambda.route({
        handler: ({res}) => {
          res.status(201).setHeader('Location', '/things/1');
          return undefined;
        },
      });
      const res = await create(restEvent('POST', '/things', {body: {}}));
      expect(res.statusCode).toBe(201);
      expect(res.headers.location).toBe('/things/1');
      expect(json(res)).toEqual({message: 'ok', data: null});
    });

    it('sends flat responses when configured', async () => {
      const flat = chassis
        .createLambdaChassis({
          response: {flat: true},
          logger: {requests: false},
        })
        .route({handler: () => ({a: 1})});
      expect(json(await flat(restEvent('GET', '/flat')))).toEqual({a: 1});
    });
  });

  describe('CORS', () => {
    it('adds headers to responses and answers preflight requests', async () => {
      const handler = chassis
        .createLambdaChassis({
          cors: {origin: ['https://app.test']},
          logger: {requests: false},
        })
        .route({handler: () => 'hi'});
      const res = await handler(
        restEvent('GET', '/x', {headers: {origin: 'https://app.test'}})
      );
      expect(res.headers['access-control-allow-origin']).toBe(
        'https://app.test'
      );

      const preflight = await handler(
        restEvent('OPTIONS', '/x', {
          headers: {
            origin: 'https://app.test',
            'access-control-request-method': 'POST',
          },
        })
      );
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers['access-control-allow-methods']).toContain(
        'POST'
      );
    });
  });

  describe('start-up failures', () => {
    it('respond 500 and retry on the next request', async () => {
      let attempts = 0;
      const handler = chassis
        .createLambdaChassis({
          database: {
            instance: async () => {
              if (++attempts === 1) throw new Error('SSM unavailable');
              return fixtures.createDatabase();
            },
          },
          logger: {requests: false},
        })
        .http(fixtures.Open);
      const failed = await handler(restEvent('GET', '/open'));
      expect(failed.statusCode).toBe(500);
      expect(json(failed)).toEqual({message: 'Something went wrong'});

      const ok = await handler(restEvent('GET', '/open'));
      expect(json(ok).data).toEqual([{open: true}]);
      expect(attempts).toBe(2);
    });
  });

  describe('configured formats', () => {
    let formats: any;
    let lambda: ReturnType<typeof chassis.createLambdaChassis>;
    beforeAll(async () => {
      formats = await fixture('formats.mjs');
      lambda = chassis.createLambdaChassis({
        ...formats.default,
        auth: {mode: 'authorizer', required: true},
        cors: true,
        logger: {requests: false},
      });
    });

    it('formats successful responses', async () => {
      const handler = lambda.route({
        handler: ({res}) => {
          res.status(201);
          return {id: 1};
        },
      });
      const res = await handler(
        restEvent('POST', '/x', {body: {}, authorizer: {claims: {sub: 'u'}}})
      );
      expect(res.statusCode).toBe(201);
      expect(json(res)).toEqual({
        status: 201,
        message: 'success',
        payload: {id: 1},
      });
    });

    it("classifies, formats and reports the project's own errors", async () => {
      formats.reported.length = 0;
      const expected = lambda.route({
        auth: false,
        handler: () => {
          throw new formats.ExpectedError('Job is closed', {
            statusCode: 409,
            suppressAlert: true,
            errPayload: {jobId: 'j1'},
          });
        },
      });
      const res = await expected(restEvent('GET', '/x'));
      expect(res.statusCode).toBe(409);
      expect(json(res)).toEqual({
        status: 409,
        errorMsg: 'Job is closed',
        payload: {jobId: 'j1'},
      });

      const unexpected = lambda.route({
        auth: false,
        handler: () => {
          throw new formats.AppError('pg: relation missing', {statusCode: 502});
        },
      });
      expect(json(await unexpected(restEvent('GET', '/x')))).toEqual({
        status: 502,
        errorMsg: 'Something went wrong',
        payload: {},
      });
      // suppressAlert kept the first one out of the reporter.
      expect(formats.reported).toEqual([502]);
    });

    it('formats errors the chassis raises itself', async () => {
      const unauthorised = await lambda.route({handler: () => 1})(
        restEvent('GET', '/x')
      );
      expect(unauthorised.statusCode).toBe(401);
      expect(json(unauthorised).errorMsg).toBe("You don't have permission");

      const widgets = lambda.http(fixtures.Open, {idParam: 'id'});
      const unrouted = await widgets(
        restEvent('POST', '/open/1', {
          pathParameters: {id: '1'},
          authorizer: {claims: {sub: 'u'}},
        })
      );
      expect(json(unrouted)).toEqual({
        status: 404,
        errorMsg: 'Not found',
        payload: {},
      });

      const badJson = await widgets({
        ...restEvent('POST', '/open', {headers: {origin: 'https://a.test'}}),
        body: '{nope',
      });
      expect(badJson.statusCode).toBe(400);
      expect(json(badJson).errorMsg).toBe('Invalid JSON body');
      // CORS headers are still sent, so the browser can read the error.
      expect(badJson.headers['access-control-allow-origin']).toBe('*');
    });

    it('answers start-up failures through the error hooks', async () => {
      const handler = chassis
        .createLambdaChassis({
          ...formats.default,
          database: {
            instance: async () => {
              throw new Error('SSM unavailable');
            },
          },
          logger: {requests: false},
        })
        .http(fixtures.Open);
      const res = await handler(restEvent('GET', '/open'));
      expect(res.statusCode).toBe(500);
      expect(json(res)).toEqual({
        status: 500,
        errorMsg: 'Something went wrong',
        payload: {},
      });
    });

    it('falls back to the defaults when an error hook throws', async () => {
      const broken = () => {
        throw new Error('formatter bug');
      };
      const handler = chassis
        .createLambdaChassis({
          errors: {classify: broken, format: broken, report: broken},
          logger: {requests: false},
        })
        .route({
          handler: () => {
            new chassis.Forbidden('nope');
          },
        });
      const res = await handler(restEvent('GET', '/x'));
      expect(res.statusCode).toBe(403);
      expect(json(res)).toEqual({message: 'nope'});
    });

    it('answers a response formatter that throws as an error', async () => {
      const handler = chassis
        .createLambdaChassis({
          response: {
            format: () => {
              throw new Error('formatter bug');
            },
          },
          logger: {requests: false},
        })
        .route({handler: () => 1});
      const res = await handler(restEvent('GET', '/x'));
      expect(res.statusCode).toBe(500);
      expect(json(res)).toEqual({message: 'Something went wrong'});
    });
  });

  describe('sqs', () => {
    let formats: any;
    beforeAll(async () => {
      formats = await fixture('formats.mjs');
    });
    const quiet = {logger: {requests: false}};

    it('retries only the messages that failed', async () => {
      const seen: unknown[] = [];
      const handler = chassis.createLambdaChassis(quiet).sqs(
        ({body}) => {
          seen.push(body);
          if (body.fail) throw new Error('boom');
        },
        {onFailure: 'return'}
      );
      const result = await handler(
        sqsEvent([
          {id: '1', body: {n: 1}},
          {id: '2', body: {n: 2, fail: true}},
          {id: '3', body: {n: 3}},
        ])
      );
      expect(failures(result)).toEqual(['2']);
      expect(seen).toHaveLength(3);
    });

    it('validates bodies and passes the validated value on', async () => {
      const seen: unknown[] = [];
      const handler = chassis.createLambdaChassis(quiet).sqs(
        ({body}) => {
          seen.push(body);
        },
        {
          onFailure: 'return',
          validate: {
            async validateAsync(body: any) {
              if (!body.jobId) throw new Error('"jobId" is required');
              return {...body, validated: true};
            },
          },
        }
      );
      const result = await handler(
        sqsEvent([
          {id: '1', body: {jobId: 'j1'}},
          {id: '2', body: {}},
          {id: '3', body: 'not json'},
        ])
      );
      expect(failures(result)).toEqual(['2', '3']);
      expect(seen).toEqual([{jobId: 'j1', validated: true}]);
    });

    it('drops what shouldRetry rejects, reporting through the error hooks', async () => {
      formats.reported.length = 0;
      class Retryable extends Error {}
      const handler = chassis
        .createLambdaChassis({...formats.default, ...quiet})
        .sqs(
          ({body}) => {
            if (body.kind === 'retryable') throw new Retryable('later');
            if (body.kind === 'expected') {
              throw new formats.ExpectedError('stale', {suppressAlert: true});
            }
            throw new formats.AppError('broken', {statusCode: 500});
          },
          {
            onFailure: 'return',
            shouldRetry: error => error instanceof Retryable,
          }
        );
      const result = await handler(
        sqsEvent([
          {id: '1', body: {kind: 'retryable'}},
          {id: '2', body: {kind: 'expected'}},
          {id: '3', body: {kind: 'broken'}},
        ])
      );
      expect(failures(result)).toEqual(['1']);
      // suppressAlert kept the expected error out of the reporter.
      expect(formats.reported).toEqual([500, 500]);
    });

    it('retries when shouldRetry throws', async () => {
      const handler = chassis.createLambdaChassis(quiet).sqs(
        () => {
          throw new Error('boom');
        },
        {
          onFailure: 'return',
          shouldRetry: () => {
            throw new Error('bug');
          },
        }
      );
      expect(failures(await handler(sqsEvent([{id: '1', body: {}}])))).toEqual([
        '1',
      ]);
    });

    it('keeps FIFO order: a failure holds back the rest of its group', async () => {
      const seen: string[] = [];
      const handler = chassis.createLambdaChassis(quiet).sqs(
        ({messageId, body}) => {
          seen.push(messageId);
          if (body.fail) throw new Error('boom');
        },
        {concurrency: 2, onFailure: 'return'}
      );
      const result = await handler(
        sqsEvent([
          {id: 'a1', body: {}, group: 'a'},
          {id: 'b1', body: {}, group: 'b'},
          {id: 'a2', body: {fail: true}, group: 'a'},
          {id: 'b2', body: {}, group: 'b'},
          {id: 'a3', body: {}, group: 'a'},
        ])
      );
      // Reported in batch order; a3 never ran.
      expect(failures(result)).toEqual(['a2', 'a3']);
      expect(seen).not.toContain('a3');
      expect(seen.filter(id => id.startsWith('a'))).toEqual(['a1', 'a2']);
      expect(seen.filter(id => id.startsWith('b'))).toEqual(['b1', 'b2']);
    });

    it('runs one message per FIFO group at a time', async () => {
      let running = 0;
      let peak = 0;
      const handler = chassis.createLambdaChassis(quiet).sqs(
        async () => {
          running++;
          peak = Math.max(peak, running);
          await new Promise(resolve => setTimeout(resolve, 5));
          running--;
        },
        {concurrency: 5}
      );
      await handler(
        sqsEvent(['1', '2', '3'].map(id => ({id, body: {}, group: 'same'})))
      );
      expect(peak).toBe(1);
    });

    it('throws by default, after processing the whole batch', async () => {
      const seen: string[] = [];
      const handler = chassis
        .createLambdaChassis(quiet)
        .sqs(({messageId, body}) => {
          seen.push(messageId);
          if (body.fail) throw new Error('boom');
        });
      await expect(
        handler(
          sqsEvent([
            {id: '1', body: {fail: true}},
            {id: '2', body: {}},
          ])
        )
      ).rejects.toMatchObject({
        message: expect.stringMatching(/1 of 2 SQS messages failed/),
        cause: {message: 'boom'},
      });
      expect(seen).toEqual(['1', '2']);
    });

    it('does not throw for messages shouldRetry drops', async () => {
      const handler = chassis.createLambdaChassis(quiet).sqs(
        () => {
          throw new Error('boom');
        },
        {shouldRetry: () => false}
      );
      expect(failures(await handler(sqsEvent([{id: '1', body: {}}])))).toEqual(
        []
      );
    });

    it('uses services and the database, and retries the batch if start-up fails', async () => {
      let attempts = 0;
      const lambda = chassis.createLambdaChassis({
        ...quiet,
        database: {
          instance: async () => {
            if (++attempts === 1) throw new Error('SSM unavailable');
            return fixtures.createDatabase();
          },
        },
        services: [fixtures.widgets],
      });
      const handler = lambda.sqs(async ({body}) => {
        await chassis.Services.get('widgets').create(body);
      });
      const event = sqsEvent([{id: '1', body: {name: 'queued'}}]);
      await expect(handler(event)).rejects.toThrow('SSM unavailable');
      expect(failures(await handler(event))).toEqual([]);
      const rows = await chassis.Services.get('widgets')._find({
        name: 'queued',
      });
      expect(rows).toHaveLength(1);
    });
  });

  describe('schedule', () => {
    const quiet = {logger: {requests: false}};

    it('unwraps scheduled events and passes configured input through', async () => {
      const inputs: unknown[] = [];
      const handler = chassis.createLambdaChassis(quiet).schedule(input => {
        inputs.push(input);
        return 'done';
      });
      expect(
        await handler({
          source: 'aws.events',
          'detail-type': 'Scheduled Event',
          detail: {},
        })
      ).toBe('done');
      await handler({token_name: 'access_token'});
      expect(inputs).toEqual([{}, {token_name: 'access_token'}]);
    });

    it('validates the input', async () => {
      const handler = chassis
        .createLambdaChassis(quiet)
        .schedule((input: any) => input, {
          validate: {
            async validateAsync(input: any) {
              if (!input.token_name)
                throw new Error('"token_name" is required');
              return {...input, checked: true};
            },
          },
        });
      expect(await handler({token_name: 'a'})).toEqual({
        token_name: 'a',
        checked: true,
      });
      await expect(handler({})).rejects.toThrow(/token_name/);
    });

    it('reports failures and rethrows them', async () => {
      const formats = await fixture('formats.mjs');
      formats.reported.length = 0;
      const handler = chassis
        .createLambdaChassis({...formats.default, ...quiet})
        .schedule(() => {
          throw new formats.AppError('refresh failed', {statusCode: 502});
        });
      await expect(handler({}, {functionName: 'refresh'})).rejects.toThrow(
        'refresh failed'
      );
      expect(formats.reported).toEqual([502]);
    });
  });

  describe("auth: mode 'authorizer'", () => {
    let secure: (event: any) => Promise<any>;
    let open: (event: any) => Promise<any>;
    beforeAll(async () => {
      const payload = (await fixture('auth-payload.mjs')).default;
      const lambda = chassis.createLambdaChassis({
        auth: {mode: 'authorizer', required: true, payload},
        logger: {requests: false},
      });
      secure = lambda.http(fixtures.Secure);
      open = lambda.http(fixtures.Open);
    });

    it('requires authorizer claims', async () => {
      expect((await secure(restEvent('GET', '/secure'))).statusCode).toBe(401);
    });

    it('sets req.user from REST Cognito claims, validated by the payload schema', async () => {
      const res = await secure(
        restEvent('GET', '/secure', {
          authorizer: {claims: {sub: 'u1', business: 'b1'}},
        })
      );
      expect(json(res).data[0].user).toEqual({sub: 'u1', businessId: 'b1'});
    });

    it('reads HTTP API JWT claims', async () => {
      const res = await secure(
        httpApiEvent('GET', '/secure', {
          authorizer: {jwt: {claims: {sub: 'u2', business: 'b2'}}},
        })
      );
      expect(json(res).data[0].user).toEqual({sub: 'u2', businessId: 'b2'});
    });

    it('rejects claims that fail the payload schema', async () => {
      const res = await secure(
        restEvent('GET', '/secure', {authorizer: {claims: {sub: 'u1'}}})
      );
      expect(res.statusCode).toBe(401);
      expect(json(res).message).toBe("You don't have permission");
    });

    it('skips services with auth = false', async () => {
      expect((await open(restEvent('GET', '/open'))).statusCode).toBe(200);
    });
  });

  describe("auth: mode 'verify'", () => {
    const good = fakeJwt({sub: 'u1', business: 'b1'});
    let authServer: http.Server;
    let secure: (event: any) => Promise<any>;
    beforeAll(async () => {
      authServer = http.createServer((req, res) => {
        const ok =
          req.url === '/verify' &&
          req.headers.authorization === `Bearer ${good}`;
        res.writeHead(ok ? 200 : 401).end(ok ? '{"data":{}}' : '');
      });
      await new Promise<void>(resolve => authServer.listen(0, resolve));
      const baseURL = `http://127.0.0.1:${(authServer.address() as AddressInfo).port}`;
      secure = chassis
        .createLambdaChassis({
          auth: {required: true, baseURL},
          logger: {requests: false},
        })
        .http(fixtures.Secure);
    });
    afterAll(() => new Promise(resolve => authServer.close(resolve)));

    it('verifies the Authorization header with the auth service', async () => {
      expect((await secure(restEvent('GET', '/secure'))).statusCode).toBe(401);
      const rejected = await secure(
        restEvent('GET', '/secure', {headers: {authorization: 'Bearer nope'}})
      );
      expect(rejected.statusCode).toBe(401);

      const res = await secure(
        restEvent('GET', '/secure', {
          headers: {Authorization: `Bearer ${good}`},
        })
      );
      expect(json(res).data[0].user).toMatchObject({sub: 'u1', business: 'b1'});
    });
  });
});
