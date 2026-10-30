import {createRequire} from 'node:module';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {FIXTURES} from '../helpers/start-app';

const require = createRequire(import.meta.url);

describe('listen: false', () => {
  it('registers services without starting the server', async () => {
    const {Chassis, Services} = require('../../dist/index.cjs');
    const express = require('express');
    const chassis = new Chassis({
      app: express(),
      rootDir: path.join(FIXTURES, 'app'),
      listen: false,
      logger: {express: {silent: true}},
    });
    await chassis.ready;
    expect(chassis.server.listening).toBe(false);
    expect(Services.get('open')).toBeDefined();

    // The app is ready to hand to something else, e.g. serverless-http.
    const server = chassis.app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    const {port} = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/open`);
    expect(await res.json()).toEqual({message: 'ok', data: [{open: true}]});
    await new Promise(resolve => server.close(resolve));
  });
});
