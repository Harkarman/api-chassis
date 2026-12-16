import type {ApiGatewayResult, LambdaRequest} from './event';

/**
 * Passed to services and hooks in place of Express's `res`. A status or
 * headers set here are used for a successful response.
 */
export class LambdaResponse {
  statusCode = 200;
  readonly headers: Record<string, string> = {};

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  setHeader(name: string, value: string | number | string[]): this {
    this.headers[name.toLowerCase()] = Array.isArray(value)
      ? value.join(', ')
      : String(value);
    return this;
  }

  getHeader(name: string): string | undefined {
    return this.headers[name.toLowerCase()];
  }
}

export interface CorsOptions {
  /**
   * Allowed origins. `'*'` allows any; `true` or a list echoes the
   * request's origin when allowed. Defaults to `'*'`.
   */
  origin?: '*' | string | string[] | true;
  /** Sends `Access-Control-Allow-Credentials: true`. */
  credentials?: boolean;
  /** Headers allowed on preflight; defaults to those the browser asks for. */
  allowHeaders?: string[];
  /** Preflight cache time in seconds. */
  maxAge?: number;
}

const ALLOWED_METHODS = 'GET,HEAD,PUT,PATCH,POST,DELETE';

/**
 * The CORS headers for a request. With a Lambda proxy integration the
 * function has to send these itself; `cors: true` in serverless.yml only
 * answers the preflight request.
 */
export function corsHeaders(
  cors: CorsOptions | boolean | undefined,
  req: Pick<LambdaRequest, 'headers' | 'method'>
): Record<string, string> {
  if (!cors) {
    return {};
  }
  const {
    origin = '*',
    credentials,
    allowHeaders,
    maxAge,
  } = cors === true ? {} : cors;
  const requestOrigin = req.headers['origin'];
  const headers: Record<string, string> = {};

  if (origin === '*' && !credentials) {
    headers['access-control-allow-origin'] = '*';
  } else {
    const allowed =
      origin === true || origin === '*'
        ? requestOrigin
        : Array.isArray(origin)
          ? requestOrigin && origin.includes(requestOrigin)
            ? requestOrigin
            : undefined
          : origin;
    if (!allowed) {
      return {};
    }
    headers['access-control-allow-origin'] = allowed;
    if (allowed === requestOrigin) {
      headers['vary'] = 'Origin';
    }
  }
  if (credentials) {
    headers['access-control-allow-credentials'] = 'true';
  }
  if (isPreflight(req)) {
    headers['access-control-allow-methods'] = ALLOWED_METHODS;
    const requested = req.headers['access-control-request-headers'];
    const allowedHeaders = allowHeaders?.join(',') ?? requested;
    if (allowedHeaders) {
      headers['access-control-allow-headers'] = allowedHeaders;
    }
    if (maxAge !== undefined) {
      headers['access-control-max-age'] = String(maxAge);
    }
  }
  return headers;
}

export function isPreflight(req: Pick<LambdaRequest, 'headers' | 'method'>) {
  return (
    req.method === 'OPTIONS' && !!req.headers['access-control-request-method']
  );
}

/** Serialises a body the way Express's `res.send` does. */
export function toResult(
  statusCode: number,
  body: any,
  headers: Record<string, string> = {}
): ApiGatewayResult {
  const isText = typeof body === 'string';
  return {
    statusCode,
    headers: {
      'content-type': isText
        ? 'text/html; charset=utf-8'
        : 'application/json; charset=utf-8',
      ...headers,
    },
    body: body == null ? '' : isText ? body : JSON.stringify(body),
  };
}
