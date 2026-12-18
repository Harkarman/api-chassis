import {createRequire} from 'node:module';
import path from 'node:path';
import * as Sentry from '@sentry/node';
import {beforeAll, beforeEach, describe, expect, it} from 'vitest';
import type {Format} from '../helpers/start-app';

const DIST = path.join(import.meta.dirname, '..', '..', 'dist');

async function loadBuild(format: Format): Promise<typeof import('../../src')> {
  return format === 'esm'
    ? import(path.join(DIST, 'index.js'))
    : createRequire(import.meta.url)(path.join(DIST, 'index.cjs'));
}

const events: Sentry.ErrorEvent[] = [];

// The project initialises Sentry itself, as an instrument.js loaded with
// --import would, before api-chassis is loaded. Events are recorded instead
// of sent.
Sentry.init({
  dsn: 'https://public@o0.ingest.sentry.io/0',
  defaultIntegrations: false,
  beforeSend(event) {
    events.push(event);
    return null;
  },
});
const projectClient = Sentry.getClient();

const lambdaContext = {
  awsRequestId: 'aws-req-1',
  functionName: 'dev-jobs-worker',
};

describe.each<Format>(['cjs', 'esm'])('sentry (%s build)', format => {
  let chassis: typeof import('../../src');
  let lambda: ReturnType<typeof chassis.createLambdaChassis>;
  beforeAll(async () => {
    chassis = await loadBuild(format);
    lambda = chassis.createLambdaChassis({
      // Ignored: the project's client is already set up.
      sentry: {dsn: 'https://other@o0.ingest.sentry.io/1'},
      logger: {requests: false},
    });
  });
  beforeEach(() => {
    events.length = 0;
  });

  it('keeps the project’s Sentry client instead of initialising another', () => {
    expect(Sentry.getClient()).toBe(projectClient);
  });

  it('reports HTTP errors with the request, but not its query or body', async () => {
    const handler = lambda.route({
      handler: () => {
        throw new Error('db down');
      },
    });
    const res = await handler(
      {
        httpMethod: 'POST',
        path: '/jobs',
        multiValueQueryStringParameters: {email: ['a@example.com']},
        headers: {'content-type': 'application/json'},
        body: '{"password":"x"}',
        requestContext: {requestId: 'api-req-1'},
      },
      lambdaContext
    );
    expect(res.statusCode).toBe(500);
    expect(events).toHaveLength(1);
    expect(events[0].tags?.['chassis.trigger']).toBe('http');
    expect(events[0].contexts?.['api-chassis']).toEqual({
      trigger: 'http',
      method: 'POST',
      path: '/jobs',
      requestId: 'api-req-1',
      awsRequestId: 'aws-req-1',
      functionName: 'dev-jobs-worker',
    });
    expect(JSON.stringify(events[0])).not.toMatch(/a@example\.com|password/);
  });

  it('does not report expected errors', async () => {
    const handler = lambda.route({
      handler: () => {
        new chassis.NotFound('no such job');
      },
    });
    expect(
      (await handler({httpMethod: 'GET', path: '/jobs/1'})).statusCode
    ).toBe(404);
    expect(events).toHaveLength(0);
  });

  it('reports SQS failures with the message', async () => {
    const handler = lambda.sqs(
      () => {
        throw new Error('crm down');
      },
      {onFailure: 'return'}
    );
    await handler(
      {
        Records: [
          {
            messageId: 'm1',
            body: '{"email":"a@example.com"}',
            attributes: {MessageGroupId: 'g1', ApproximateReceiveCount: '2'},
            eventSourceARN: 'arn:aws:sqs:ap-south-1:123:dev-crm-sync.fifo',
          },
        ],
      },
      lambdaContext
    );
    expect(events).toHaveLength(1);
    expect(events[0].contexts?.['api-chassis']).toEqual({
      trigger: 'sqs',
      queue: 'dev-crm-sync.fifo',
      messageId: 'm1',
      groupId: 'g1',
      receiveCount: 2,
      outcome: 'retry',
      awsRequestId: 'aws-req-1',
      functionName: 'dev-jobs-worker',
    });
    expect(JSON.stringify(events[0])).not.toMatch(/a@example\.com/);
  });

  it('reports scheduled failures with the function', async () => {
    const handler = lambda.schedule(() => {
      throw new Error('token refresh failed');
    });
    await expect(handler({}, lambdaContext)).rejects.toThrow();
    expect(events).toHaveLength(1);
    expect(events[0].contexts?.['api-chassis']).toEqual({
      trigger: 'schedule',
      functionName: 'dev-jobs-worker',
      awsRequestId: 'aws-req-1',
    });
  });
});
