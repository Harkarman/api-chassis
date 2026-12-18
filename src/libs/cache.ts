import type {Redis, RedisOptions} from 'ioredis';
import {Logger} from '../logger';
import {lazy} from './dependency';

const ioredis = lazy<typeof import('ioredis')>('ioredis', 'Cache');

export interface CacheOptions {
  redisUrl: string;
  keyPrefix: string;
  redisOptions?: RedisOptions;
}

export class Cache {
  static client: Redis;

  /** Connects `Cache.client`; done for you by the `caching` option. */
  static connect({redisUrl, keyPrefix, redisOptions = {}}: CacheOptions) {
    Cache.client = new (ioredis().Redis)(redisUrl, {
      keyPrefix: keyPrefix,
      ...redisOptions,
    });
    Cache.client.on('connect', () => {
      Logger.info('Successfully connected to Redis Cache 🎉');
    });

    Cache.client.on('error', (error: any) => {
      Logger.error('Unable connected to Redis Cache', {
        error,
      });
    });
    return Cache.client;
  }
  static async set(key: string, value: any, expirationInSeconds = 600) {
    await Cache.client.set(
      key,
      JSON.stringify(value),
      'EX',
      expirationInSeconds
    );
  }

  static async get(key: string) {
    const cacheData = await Cache.client.get(key);
    if (!cacheData) {
      return null;
    }
    const data = JSON.parse(cacheData);

    return data;
  }

  static async delete(key: string) {
    await Cache.client.del(key);
  }
}
