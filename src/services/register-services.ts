import type {Application, Response} from 'express';
import {promises} from 'fs';
import path from 'path';
import {
  resolveDatabase,
  type IAuth,
  type IDatabase,
  type IErrors,
  type IResponse,
} from '../config';
import {
  runRoute,
  runService,
  type PipelineOptions,
  type PipelineResult,
  type RouteDefinition,
  type ServiceMethod,
} from '../core/pipeline';
import {
  createServiceEntry,
  isServiceBundle,
  type ServiceBundle,
} from '../core/service-entry';
import {lazy} from '../libs/dependency';
import {getInternalToken} from '../libs/internal-token';
import {Logger} from '../logger';
import {
  isServiceEntry,
  loadOptionalModule,
  resolveRootDir,
} from './load-module';

export {getJWTDecoded} from '../core/pipeline';

const express = lazy<typeof import('express')>(
  'express',
  'The Express chassis'
);

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

const SERVICE_FILE_EXTENSIONS = new Set([
  '.js',
  '.cjs',
  '.mjs',
  '.ts',
  '.cts',
  '.mts',
]);

async function loadService(serviceDirPath: string, serviceName: string) {
  const service =
    (await loadOptionalModule(`${serviceDirPath}/${serviceName}`)) ??
    // nested layout: services/<name>/service
    (await loadOptionalModule(`${serviceDirPath}/${serviceName}/service`));
  if (!service) {
    throw new Error(
      `No service file found for "${serviceName}" (expected services/${serviceName}/service or services/${serviceName}/index)`
    );
  }
  return service;
}

/**
 * Loads a service folder (or single file) as a bundle. A folder's `index`
 * may default-export a `defineService({...})` bundle; any part it leaves out
 * comes from the folder's `model`, `validator` and `hooks` files.
 */
async function loadServiceBundle(
  serviceDirPath: string,
  entryName: string,
  serviceName: string
): Promise<ServiceBundle> {
  const dir = `${serviceDirPath}/${serviceName}`;
  const [serviceModule, modelModule, validatorModule, hooksModule] =
    await Promise.all([
      loadService(serviceDirPath, entryName),
      loadOptionalModule(`${dir}/model`),
      loadOptionalModule(`${dir}/validator`),
      loadOptionalModule(`${dir}/hooks`),
    ]);
  const defined: Partial<ServiceBundle> = isServiceBundle(serviceModule.default)
    ? serviceModule.default
    : {service: serviceModule.default};
  return {
    service: defined.service!,
    model: defined.model ?? modelModule?.default,
    validator: defined.validator ?? validatorModule?.default,
    hooks: defined.hooks ?? hooksModule?.default,
  };
}

/** Sends a pipeline result, unless the service already responded itself. */
function send(res: Response, result: PipelineResult) {
  if (res.headersSent) {
    return;
  }
  if (result.status) {
    res.status(result.status);
  }
  return res.send(result.body);
}

const methods: {method: Method; url: string; func: ServiceMethod}[] = [
  {method: 'get', url: '/', func: 'find'},
  {method: 'get', url: '/:id', func: 'get'},
  {method: 'post', url: '/', func: 'create'},
  {method: 'patch', url: '/:id', func: 'patch'},
  {method: 'put', url: '/:id', func: 'update'},
  {method: 'delete', url: '/:id', func: 'remove'},
];

export async function registerServices(
  app: Application,
  auth?: IAuth,
  responseType?: IResponse,
  database?: IDatabase,
  rootDir?: string,
  errors?: IErrors
) {
  const appDir = resolveRootDir(rootDir);
  const serviceDirPath = path.join(appDir, 'services');

  const entries = await promises.readdir(serviceDirPath, {
    withFileTypes: true,
  });
  const serviceEntries = entries.filter(
    entry =>
      isServiceEntry(entry.name) &&
      (entry.isDirectory() ||
        SERVICE_FILE_EXTENSIONS.has(path.extname(entry.name)))
  );

  if (auth?.required && !getInternalToken()) {
    Logger.warn(
      'INTERNAL_TOKEN is not set, so service-to-service requests must authenticate like any other request',
      {}
    );
  }

  const db = await resolveDatabase(database);
  const options: PipelineOptions = {auth, response: responseType, errors};
  const services: {[serviceName: string]: any} = {};

  for (const entry of serviceEntries) {
    // services/widgets.js is mounted at /widgets, not /widgets.js
    const serviceName = entry.isDirectory()
      ? entry.name
      : path.parse(entry.name).name;
    const serviceEntry = createServiceEntry(
      serviceName,
      await loadServiceBundle(serviceDirPath, entry.name, serviceName),
      db
    );
    services[serviceName] = serviceEntry.service;

    const router = express().Router();
    for (const {method, url, func} of methods) {
      router[method](url, async (req, res) => {
        const {params, query, body, baseUrl} = req;
        const result = await runService(
          serviceEntry,
          func,
          {id: params.id as string, query, body, req, res},
          options,
          {baseUrl, url}
        );
        return send(res, result);
      });
    }
    app.set('services', services);

    app.use(`/${serviceName}`, router);
  }
  return services;
}

/** Mounts a route on an Express router. */
export function registerRoute(
  router: ReturnType<typeof import('express').Router>,
  method: Method,
  url: string,
  route: RouteDefinition,
  options: PipelineOptions
) {
  router[method](url, async (req, res) => {
    const {params, query, body, baseUrl} = req;
    const result = await runRoute(
      route,
      {params, query, body, req, res},
      options,
      {baseUrl, url}
    );
    return send(res, result);
  });
}
