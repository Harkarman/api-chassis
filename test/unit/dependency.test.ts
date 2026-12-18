import {describe, expect, it} from 'vitest';
import {lazy} from '../../src/libs/dependency';

describe('lazy', () => {
  it('names the package and the feature when it is not installed', () => {
    expect(lazy('not-a-real-package', 'Queue')).toThrow(
      /Queue needs not-a-real-package.*npm install not-a-real-package/
    );
  });

  it('loads an installed package', () => {
    expect(
      lazy<typeof import('ioredis')>('ioredis', 'Cache')().Redis
    ).toBeTypeOf('function');
  });
});
