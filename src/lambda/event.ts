import qs from 'qs';
import {HttpError} from '../errors';
import type {PipelineRequest} from '../core/pipeline';
import {Logger} from '../logger';

/**
 * The parts of an API Gateway proxy event the chassis reads: REST API
 * (payload format 1.0) or HTTP API (2.0).
 */
export interface ApiGatewayEvent {
  version?: string;
  // REST API (1.0)
  httpMethod?: string;
  path?: string;
  headers?: Record<string, string | undefined> | null;
  multiValueHeaders?: Record<string, string[] | undefined> | null;
  queryStringParameters?: Record<string, string | undefined> | null;
  multiValueQueryStringParameters?: Record<string, string[] | undefined> | null;
  // HTTP API (2.0)
  rawPath?: string;
  rawQueryString?: string;
  cookies?: string[];
  // both
  pathParameters?: Record<string, string | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext?: any;
  [key: string]: any;
}

/** What a Lambda handler returns to API Gateway (either payload format). */
export interface ApiGatewayResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded?: boolean;
}

/** The request passed to hooks and services, in place of Express's `req`. */
export interface LambdaRequest extends PipelineRequest {
  method: string;
  path: string;
  /** Path and query string, like Express's `req.originalUrl`. */
  originalUrl: string;
  url: string;
  headers: Record<string, string>;
  params: Record<string, string>;
  query: any;
  /**
   * Parsed JSON body, also when there's no Content-Type; undefined for other
   * content types (see `rawBody`).
   */
  body: any;
  /** The body as received, base64-decoded. */
  rawBody?: string;
  user?: any;
  requestContext?: any;
  event: ApiGatewayEvent;
  context?: unknown;
}

function isHttpApi(event: ApiGatewayEvent) {
  return event.version === '2.0';
}

function normaliseHeaders(event: ApiGatewayEvent): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) {
      headers[name.toLowerCase()] = value;
    }
  }
  // REST APIs put repeated headers here; join them the way Node does.
  for (const [name, values] of Object.entries(event.multiValueHeaders ?? {})) {
    if (values?.length) {
      headers[name.toLowerCase()] = values.join(', ');
    }
  }
  if (event.cookies?.length) {
    headers['cookie'] = event.cookies.join('; ');
  }
  return headers;
}

function rawQueryString(event: ApiGatewayEvent): string {
  if (isHttpApi(event)) {
    return event.rawQueryString ?? '';
  }
  // REST APIs hand over decoded parameters; re-encode them for qs.
  const multi =
    event.multiValueQueryStringParameters ??
    Object.fromEntries(
      Object.entries(event.queryStringParameters ?? {}).map(([key, value]) => [
        key,
        value === undefined ? [] : [value],
      ])
    );
  return Object.entries(multi)
    .flatMap(([key, values]) =>
      (values ?? []).map(
        value => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`
      )
    )
    .join('&');
}

/** Parses a query string the way Express's "extended" query parser does. */
export function parseQuery(query: string): any {
  return qs.parse(query, {allowPrototypes: true});
}

function isJson(contentType: string | undefined) {
  const type = contentType?.split(';')[0].trim().toLowerCase();
  return type === 'application/json' || !!type?.endsWith('+json');
}

const unparsedTypes = new Set<string>();

/** Warns once per content type, as the handler only sees `undefined`. */
function warnUnparsed(contentType: string | undefined) {
  const type = contentType ?? 'none';
  // The header is the client's, so don't remember endless variations.
  if (unparsedTypes.has(type) || unparsedTypes.size >= 20) {
    return;
  }
  unparsedTypes.add(type);
  Logger.warn(
    'Request body was not parsed because it is not JSON, so `body` is undefined; read `req.rawBody` instead',
    {contentType: type}
  );
}

/** For requests without a Content-Type: the body if it's a JSON object. */
function tryParseObject(rawBody: string): object | undefined {
  try {
    const value = JSON.parse(rawBody);
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

function parseBody(
  event: ApiGatewayEvent,
  headers: Record<string, string>
): {body: any; rawBody?: string} {
  if (event.body == null || event.body === '') {
    return {rawBody: undefined, body: undefined};
  }
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  const contentType = headers['content-type'];
  if (!isJson(contentType)) {
    const body = contentType ? undefined : tryParseObject(rawBody);
    if (body === undefined) {
      warnUnparsed(contentType);
    }
    return {rawBody, body};
  }
  try {
    return {rawBody, body: JSON.parse(rawBody)};
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

/**
 * Builds the request object from an API Gateway event. Throws a 400
 * HttpError for a malformed JSON body.
 */
export function toLambdaRequest(
  event: ApiGatewayEvent,
  context?: unknown
): LambdaRequest {
  const headers = normaliseHeaders(event);
  const method = (
    isHttpApi(event) ? event.requestContext?.http?.method : event.httpMethod
  )?.toUpperCase();
  const path = (isHttpApi(event) ? event.rawPath : event.path) ?? '/';
  const queryString = rawQueryString(event);
  const params: Record<string, string> = {};
  for (const [name, value] of Object.entries(event.pathParameters ?? {})) {
    if (value !== undefined) {
      params[name] = value;
    }
  }
  const {body, rawBody} = parseBody(event, headers);
  const originalUrl = queryString ? `${path}?${queryString}` : path;

  return {
    method: method ?? 'GET',
    path,
    originalUrl,
    url: originalUrl,
    headers,
    params,
    query: parseQuery(queryString),
    body,
    rawBody,
    requestContext: event.requestContext,
    event,
    context,
  };
}
