import type {DrizzleDatabase} from '../services/databases';
import type {IChassisServiceProps} from '../services/service';
import type {ServiceEntry} from './pipeline';

type Class<T = any> = new (...args: any[]) => T;

/**
 * A service with its optional model, validator and hooks: the same parts as
 * the files in a `services/<name>/` folder, imported explicitly.
 */
export interface ServiceBundle {
  /**
   * The key for `Services.get()` on Lambda. Defaults to the service class's
   * name. Ignored when the chassis loads the folder from disk, where the
   * folder name is used.
   */
  name?: string;
  service: Class;
  /** The Drizzle table (what `model` default-exports). */
  model?: unknown;
  validator?: Class;
  hooks?: Class;
}

/**
 * Declares a service bundle. Default-export it from `services/<name>/index`
 * and the folder works both ways: the Express chassis finds it on disk, and
 * Lambda handlers import it.
 */
export function defineService<B extends ServiceBundle>(bundle: B): B {
  return bundle;
}

export function isServiceBundle(value: any): value is ServiceBundle {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof value.service === 'function'
  );
}

export function serviceName(bundle: ServiceBundle): string {
  return bundle.name ?? bundle.service.name;
}

/** Instantiates a bundle's service, validator and hooks. */
export function createServiceEntry(
  name: string,
  bundle: ServiceBundle,
  db?: DrizzleDatabase
): ServiceEntry {
  const serviceConfig: Partial<IChassisServiceProps> = {};
  if (bundle.model) {
    serviceConfig.Model = bundle.model;
  }
  serviceConfig.db = db;

  return {
    name,
    service: new bundle.service(serviceConfig),
    validator: bundle.validator ? new bundle.validator() : undefined,
    hooks: bundle.hooks ? new bundle.hooks() : undefined,
  };
}
