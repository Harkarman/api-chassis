import {createRequire} from 'module';

// import.meta.url is shimmed in the CJS build (tsup `shims`).
const requireDependency = createRequire(import.meta.url);

/**
 * Loads a dependency on first use instead of at import time, so importing
 * api-chassis doesn't load Express, socket.io or BullMQ where they aren't
 * used (e.g. on Lambda, where Express may not even be installed).
 */
export function lazy<T>(name: string): () => T {
  let mod: T | undefined;
  return () => (mod ??= requireDependency(name));
}
