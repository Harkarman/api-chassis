import {types} from 'util';

const MAX_DEPTH = 5;

function isError(value: unknown): value is Error {
  return value instanceof Error || types.isNativeError(value);
}

function isPrimitive(value: unknown) {
  return value === null || !['object', 'function'].includes(typeof value);
}

/**
 * An error as plain data for JSON logs: name, message, stack, causes, and
 * simple properties such as `code` or `status`. Objects attached to an error
 * are left out, as they can hold credentials (an axios error's `config` has
 * the request's headers) or whole sockets.
 */
export function serializeError(error: Error, depth = 0): any {
  const output: Record<string, unknown> = {
    name: error.name,
    message: error.message,
    stack: error.stack,
  };
  for (const [key, value] of Object.entries(error)) {
    if (!(key in output) && isPrimitive(value)) {
      output[key] = value;
    }
  }
  if (depth < MAX_DEPTH) {
    const {cause, errors} = error as {cause?: unknown; errors?: unknown};
    if (isError(cause)) {
      output.cause = serializeError(cause, depth + 1);
    } else if (cause !== undefined && isPrimitive(cause)) {
      output.cause = cause;
    }
    // AggregateError
    if (Array.isArray(errors)) {
      output.errors = errors
        .slice(0, 10)
        .filter(isError)
        .map(item => serializeError(item, depth + 1));
    }
  }
  return output;
}

/**
 * A JSON.stringify replacer that writes errors out in full; on their own
 * they become `{}`.
 */
export function errorReplacer(this: any, key: string, value: unknown) {
  // `value` has been through toJSON (which axios errors have); the holder
  // still has the original.
  const original = this?.[key];
  if (isError(original)) {
    return serializeError(original);
  }
  return typeof value === 'bigint' ? value.toString() : value;
}
