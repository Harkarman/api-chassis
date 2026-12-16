import {Server} from 'http';
import type {AddressInfo} from 'net';
import EventEmitter from 'events';
import type {Application, Router} from 'express';
import type {RedisOptions} from 'ioredis';
import type {MicroServiceNames, ServiceTypes, SubMicroServiceNames} from '.';
import type {IAuth, ICaching, IDatabase, IErrors, IResponse} from './config';
import {
  handleError,
  type PipelineOptions,
  type RouteDefinition,
} from './core/pipeline';
import {HttpError} from './errors';
import {MicroService, registerMicroServices} from './services';
import {registerRoute, registerServices} from './services/register-services';
import {InternalLogs} from './libs/logs';
import {Socket} from './libs/socket';
import {Logger} from './logger';
import type {LoggerOptions} from 'express-winston';
import {Cache} from './libs/cache';
import {lazy} from './libs/dependency';
import {initSentry, type ISentry} from './libs/sentry';

const express = lazy<typeof import('express')>(
  'express',
  'The Express chassis'
);
const socketIo = lazy<typeof import('socket.io')>(
  'socket.io',
  'Socket.IO support'
);
const redisAdapter = lazy<typeof import('@socket.io/redis-adapter')>(
  '@socket.io/redis-adapter',
  'The Socket.IO Redis adapter'
);
const ioredis = lazy<typeof import('ioredis')>(
  'ioredis',
  'The Socket.IO Redis adapter'
);

export const EVENTS = {
  SERVER_STARTED: 'SERVER_STARTED',
  SERVICES_REGISTERED: 'SERVICES_REGISTERED',
};
export class Services {
  private static services: ServiceTypes;
  static get<T extends keyof ServiceTypes>(service: T): ServiceTypes[T] {
    return this.services[service];
  }
  static set(services: any) {
    Services.services = services;
  }
}

export interface IMicroServices {
  [microService: string]: {
    [service: string]: MicroService;
  };
}

export class MicroServices {
  private static services: IMicroServices;
  static get<
    U extends keyof MicroServiceNames,
    T extends keyof SubMicroServiceNames,
  >(microServiceName: U, service: T): MicroService {
    return this.services[microServiceName as string][service as string];
  }
  static set(services: IMicroServices) {
    MicroServices.services = services;
  }
}

export const ChassisEvents = new EventEmitter();

export interface IExpressOptions {
  limit?: string;
}

export interface ISocket {
  enable: boolean;
  socketCorsOrigin: string;
  redis?: {
    url?: string;
    redisOptions?: RedisOptions;
  };
}

export interface Config {
  app: Application;
  /**
   * Directory containing the `services/` and `micro-services/` folders.
   * Defaults to the directory of the entry script.
   */
  rootDir?: string;
  database?: IDatabase;
  /**
   * Set to false to register services without starting the server, e.g. to
   * hand the app to supertest or serverless-http. Defaults to true.
   */
  listen?: boolean;
  auth?: IAuth;
  socket?: ISocket;
  sentry?: ISentry;
  caching?: ICaching;
  logger?: {
    express?: Partial<LoggerOptions>;
  };
  express?: IExpressOptions;
  response?: IResponse;
  /** Project-specific error statuses, bodies and reporting. */
  errors?: IErrors;
}

export type RouteMethod = 'get' | 'post' | 'patch' | 'put' | 'delete';

export class Chassis {
  readonly app: Application;
  readonly server: Server;
  /**
   * Resolves once services are registered and the server is listening (or
   * just registered, with `listen: false`).
   */
  readonly ready: Promise<void>;
  private readonly routes: Router;
  private readonly options: PipelineOptions;
  constructor({
    app,
    rootDir,
    database,
    listen = true,
    express,
    auth,
    response,
    errors,
    logger,
    socket,
    caching,
    sentry,
  }: Config) {
    this.app = app;
    this.options = {auth, response, errors};
    this.server = new Server(app);
    initSentry(sentry);
    this.init(express?.limit ?? '50mb', logger?.express);
    // Mounted before the services and the 404 handler, so routes added at
    // any time are reachable.
    this.routes = this.initRoutes();
    this.initSocket(socket?.enable, socket?.redis, socket?.socketCorsOrigin);
    this.initCache(caching);
    const microServicesRegistered = registerMicroServices(rootDir).then(
      services => {
        MicroServices.set(services);
      }
    );
    const servicesRegistered = registerServices(
      this.app,
      auth,
      response,
      database,
      rootDir,
      errors
    ).then(services => {
      Services.set(services);
      this.initExpress404();
      ChassisEvents.emit(EVENTS.SERVICES_REGISTERED, true);
      if (!listen) {
        return;
      }
      return new Promise<void>((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(process.env.PORT ?? 3000, () => {
          const port = (this.server.address() as AddressInfo).port;
          ChassisEvents.emit(EVENTS.SERVER_STARTED, port);
          Logger.info(`Server Started ${port}`);
          resolve();
        });
      });
    });
    this.ready = Promise.all([
      microServicesRegistered,
      servicesRegistered,
    ]).then(() => undefined);
    // Log startup failures (e.g. a broken service file); the rethrow still
    // crashes the process unless the caller handles `ready`.
    this.ready.catch(error => {
      Logger.error('api-chassis failed to start', {error});
      throw error;
    });
  }

  /**
   * Adds an endpoint that isn't CRUD on a table. It goes through the same
   * auth, hooks, validation and error handling as service methods.
   */
  route(method: RouteMethod, path: string, route: RouteDefinition): this {
    registerRoute(this.routes, method, path, route, this.options);
    return this;
  }

  private init(limit: string = '50mb', loggerOptions?: Partial<LoggerOptions>) {
    // Express 5 defaults to the "simple" parser; keep nested query objects
    // (e.g. ?price[$gt]=5) working as they did on Express 4.
    this.app.set('query parser', 'extended');
    this.app.use(InternalLogs.middleware(loggerOptions));
    this.app.use(express().json({limit}));
  }

  private initRoutes() {
    const routes = express().Router();
    this.app.use(routes);
    return routes;
  }

  private initSocket(
    enable?: boolean,
    redis?: ISocket['redis'],
    socketCorsOrigin?: string
  ) {
    if (enable) {
      Socket.io = new (socketIo().Server)(this.server, {
        cors: {
          origin: socketCorsOrigin,
        },
      });
      if (redis) {
        const {Redis} = ioredis();
        const pubClient = redis.url
          ? new Redis(redis.url, redis.redisOptions ?? {})
          : new Redis(redis.redisOptions ?? {});
        const subClient = pubClient.duplicate();
        Socket.io.adapter(redisAdapter().createAdapter(pubClient, subClient));
        Logger.info('Redis added to socket');
      }
    }
  }

  private initExpress404() {
    this.app.get('/healthz', (_, res) => {
      return res.status(200).send({
        message: 'ok',
        status: 200,
      });
    });

    this.app.use(async (req, res) => {
      const {status, body} = await handleError(
        new HttpError(404, 'Not found'),
        this.options,
        req
      );
      return res.status(status!).send(body);
    });
  }

  private initCache(caching: Config['caching']): void {
    if (caching) {
      Cache.connect(caching);
    }
  }
}
