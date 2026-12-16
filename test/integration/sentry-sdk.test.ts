import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {beforeEach, describe, expect, it} from 'vitest';
import type {SentrySdk} from '../../src';
import type {Format} from '../helpers/start-app';

const DIST = path.join(import.meta.dirname, '..', '..', 'dist');

async function loadBuild(format: Format): Promise<typeof import('../../src')> {
  return format === 'esm'
    ? import(path.join(DIST, 'index.js'))
    : createRequire(import.meta.url)(path.join(DIST, 'index.cjs'));
}

/** A Sentry SDK of some other version, recording what it's given. */
class FakeSdk implements SentrySdk {
  client: unknown;
  calls: string[] = [];
  reports: {error: unknown; tags: any; contexts: any}[] = [];
  private scope?: {tags: any; contexts: any};
  init(options: any) {
    this.calls.push('init');
    this.client = options;
  }
  getClient() {
    return this.client;
  }
  captureException(error: unknown) {
    this.calls.push('capture');
    this.reports.push({error, tags: {}, contexts: {}, ...this.scope});
  }
  withScope(callback: (scope: any) => void) {
    const scope = {tags: {} as any, contexts: {} as any};
    this.scope = scope;
    callback({
      setTag: (key: string, value: unknown) => (scope.tags[key] = value),
      setContext: (key: string, value: unknown) =>
        (scope.contexts[key] = value),
    });
    this.scope = undefined;
  }
  async flush() {
    this.calls.push('flush');
  }
}

describe.each<Format>(['cjs', 'esm'])('sentry.sdk (%s build)', format => {
  let sdk: FakeSdk;
  beforeEach(() => {
    sdk = new FakeSdk();
  });

  const failing = async (sentry: object) => {
    const {createLambdaChassis} = await loadBuild(format);
    const handler = createLambdaChassis({
      sentry,
      logger: {requests: false},
    }).route({
      handler: () => {
        throw new Error('db down');
      },
    });
    return handler({httpMethod: 'GET', path: '/jobs'});
  };

  it('reports through the given SDK, then flushes it', async () => {
    sdk.client = {};
    expect((await failing({sdk})).statusCode).toBe(500);
    expect(sdk.calls).toEqual(['capture', 'flush']);
    expect(sdk.reports[0].error).toMatchObject({message: 'db down'});
    expect(sdk.reports[0].tags).toEqual({'chassis.trigger': 'http'});
    expect(sdk.reports[0].contexts['api-chassis']).toMatchObject({
      method: 'GET',
      path: '/jobs',
    });
  });

  it('initialises the given SDK when there is a dsn', async () => {
    await failing({sdk, dsn: 'https://x@o0.ingest.sentry.io/0'});
    expect(sdk.calls).toEqual(['init', 'capture', 'flush']);
    expect(sdk.client).toMatchObject({dsn: 'https://x@o0.ingest.sentry.io/0'});
  });

  it('does not initialise an SDK that already is', async () => {
    sdk.client = {};
    await failing({sdk, dsn: 'https://x@o0.ingest.sentry.io/0'});
    expect(sdk.calls).toEqual(['capture', 'flush']);
  });
});

/**
 * Runs a script in a fresh process that records whether @sentry/node gets
 * loaded, and optionally makes it unresolvable.
 */
function run(format: Format, script: string, installed = true) {
  const file =
    format === 'esm'
      ? pathToFileURL(path.join(DIST, 'index.js')).href
      : path.join(DIST, 'index.cjs');
  const load =
    format === 'esm'
      ? `await import(${JSON.stringify(file)})`
      : `module.createRequire(import.meta.url)(${JSON.stringify(file)})`;
  const code = `
    import module from 'node:module';
    let loaded = false;
    module.registerHooks({
      resolve(specifier, context, next) {
        if (!${installed} && specifier.startsWith('@sentry/')) {
          throw Object.assign(new Error('not installed: ' + specifier), {
            code: 'MODULE_NOT_FOUND',
          });
        }
        return next(specifier, context);
      },
      load(url, context, next) {
        if (url.includes('/@sentry/node/')) loaded = true;
        return next(url, context);
      },
    });
    const chassis = ${load};
    const output = {};
    ${script}
    console.log('RESULT' + JSON.stringify({...output, loaded}));
    process.exit(0);
  `;
  const stdout = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', code],
    {encoding: 'utf8', cwd: path.join(DIST, '..')}
  );
  return JSON.parse(stdout.slice(stdout.lastIndexOf('RESULT') + 6));
}

const FAILING_ROUTE = `
  const handler = chassis.createLambdaChassis(config).route({
    handler: () => { throw new Error('db down'); },
  });
  output.status = (await handler({httpMethod: 'GET', path: '/'})).statusCode;
`;

describe.each<Format>(['cjs', 'esm'])(
  '@sentry/node as an optional peer (%s build)',
  format => {
    it('is not loaded when Sentry is not used', () => {
      expect(run(format, `const config = {}; ${FAILING_ROUTE}`)).toEqual({
        status: 500,
        loaded: false,
      });
    });

    it('is loaded and initialised for a dsn', () => {
      const result = run(
        format,
        `const events = [];
         const config = {sentry: {
           dsn: 'https://x@o0.ingest.sentry.io/0',
           options: {beforeSend: e => { events.push(e); return null; }},
         }};
         ${FAILING_ROUTE}
         output.events = events.length;`
      );
      expect(result).toEqual({status: 500, events: 1, loaded: true});
    });

    it('is not needed otherwise', () => {
      expect(run(format, `const config = {}; ${FAILING_ROUTE}`, false)).toEqual(
        {status: 500, loaded: false}
      );
    });

    it('fails start-up when a dsn needs it and it is missing', () => {
      const result = run(
        format,
        `try {
           chassis.createLambdaChassis({sentry: {dsn: 'https://x@o0.ingest.sentry.io/0'}});
         } catch (error) { output.message = error.message; }`,
        false
      );
      expect(result.message).toMatch(/Install @sentry\/node/);
    });
  }
);
