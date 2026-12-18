import {AxiosError, AxiosHeaders} from 'axios';
import winston from 'winston';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {Logger} from '../../src/logger';

describe('Logger', () => {
  const lines: any[] = [];
  let original: winston.transport[];
  beforeEach(() => {
    lines.length = 0;
    original = [...Logger.instance.transports];
    Logger.instance.clear();
    const transport = new winston.transports.Console();
    transport.log = (info: any, next: () => void) => {
      lines.push(JSON.parse(info[Symbol.for('message')]));
      next();
    };
    Logger.instance.add(transport);
  });
  afterEach(() => {
    Logger.instance.clear();
    original.forEach(transport => Logger.instance.add(transport));
  });

  it('writes errors with their stack, causes and simple properties', () => {
    const error = Object.assign(
      new Error('query failed', {cause: new TypeError('root')}),
      {code: '23505', client: {password: 'hunter2'}}
    );
    Logger.error('Failed', {jobId: 'j1', error});
    expect(lines[0]).toMatchObject({
      level: 'error',
      message: 'Failed',
      jobId: 'j1',
      error: {
        name: 'Error',
        message: 'query failed',
        code: '23505',
        stack: expect.stringContaining('logger.test.ts'),
        cause: {name: 'TypeError', stack: expect.stringContaining('root')},
      },
    });
    expect(JSON.stringify(lines[0])).not.toContain('hunter2');
  });

  it('adds a timestamp', () => {
    Logger.info('hello');
    expect(Date.parse(lines[0].timestamp)).not.toBeNaN();
  });

  it('keeps request headers out of axios errors', () => {
    const error = new AxiosError('bad gateway', 'ERR_BAD_RESPONSE', {
      url: '/x',
      headers: new AxiosHeaders({authorization: 'Bearer secret'}),
    });
    Logger.error('Error billing', {error});
    expect(lines[0].error).toMatchObject({
      message: 'bad gateway',
      code: 'ERR_BAD_RESPONSE',
    });
    expect(JSON.stringify(lines[0])).not.toContain('secret');
  });

  it('copes with circular causes, aggregates and nested errors', () => {
    const circular: any = new Error('loop');
    circular.cause = circular;
    Logger.error('a', {error: circular});
    Logger.error('b', {error: new AggregateError([new Error('one')], 'all')});
    Logger.error('c', {results: [{error: new Error('deep')}]});
    expect(lines[0].error.cause.message).toBe('loop');
    expect(lines[1].error.errors[0].message).toBe('one');
    expect(lines[2].results[0].error.stack).toContain('deep');
  });

  it('keeps the stack when the error is the payload itself', () => {
    Logger.error('Worker error', new Error('gone'));
    expect(lines[0].stack).toContain('gone');
  });
});
