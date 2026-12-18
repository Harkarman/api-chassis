import {createRequire} from 'module';
import {fileURLToPath} from 'url';

// import.meta.url is shimmed in the CJS build (tsup `shims`).
const requireDependency = createRequire(import.meta.url);

/**
 * Loads a dependency on first use instead of at import time, so importing
 * api-chassis doesn't load Express, socket.io or BullMQ where they aren't
 * used (e.g. on Lambda, where Express may not even be installed).
 *
 * `feature` is for optional peer dependencies: what needs it, for the error
 * when it isn't installed.
 */
export function lazy<T>(name: string, feature?: string): () => T {
  let mod: T | undefined;
  return () => (mod ??= load<T>(name, feature));
}

function load<T>(name: string, feature?: string): T {
  try {
    return requireDependency(name);
  } catch (error: any) {
    if (
      feature &&
      error?.code === 'MODULE_NOT_FOUND' &&
      error.message?.includes(`'${name}'`)
    ) {
      throw new Error(
        `${feature} needs ${name}, which isn't installed. Run: npm install ${name}`,
        {cause: error}
      );
    }
    throw error;
  }
}

/**
 * Loads a dependency the project may also import itself, on first use. The
 * ESM build loads the ESM copy, so both get the same module instance;
 * `require` alone would load the CommonJS one next to it.
 */
export function requireShared<T>(name: string): T {
  let resolved: string | undefined;
  try {
    // Undefined in the CJS build.
    resolved = import.meta.resolve?.(name);
  } catch {
    // Not resolvable this way (or not installed): let `require` decide.
  }
  return requireDependency(
    resolved?.startsWith('file:') ? fileURLToPath(resolved) : name
  );
}
