import {describe, expect, it, vi} from 'vitest';
import {Logger} from '../../src/logger';
import {getAuthorizerClaims} from '../../src/core/pipeline';
import {isHttpError} from '../../src/errors';
import {toLambdaRequest} from '../../src/lambda/event';
import {corsHeaders, isPreflight, toResult} from '../../src/lambda/response';

describe('toLambdaRequest (REST API, payload 1.0)', () => {
  const event = {
    httpMethod: 'post',
    path: '/widgets/7',
    pathParameters: {id: '7'},
    headers: {'Content-Type': 'application/json', 'X-One': 'a'},
    multiValueHeaders: {'X-Many': ['a', 'b']},
    queryStringParameters: {'price[$gt]': '5', tag: 'b'},
    multiValueQueryStringParameters: {'price[$gt]': ['5'], tag: ['a', 'b']},
    body: '{"name":"bolt"}',
    requestContext: {authorizer: {claims: {sub: 'u1'}}},
  };

  it('reads the method, path and parameters', () => {
    const req = toLambdaRequest(event);
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/widgets/7');
    expect(req.params).toEqual({id: '7'});
    expect(req.requestContext).toBe(event.requestContext);
  });

  it('parses query strings like Express does, repeated keys included', () => {
    const req = toLambdaRequest(event);
    expect(req.query).toEqual({price: {$gt: '5'}, tag: ['a', 'b']});
    expect(req.originalUrl).toBe('/widgets/7?price%5B%24gt%5D=5&tag=a&tag=b');
  });

  it('falls back to single-value query parameters', () => {
    const req = toLambdaRequest({
      ...event,
      multiValueQueryStringParameters: null,
      queryStringParameters: {q: 'a b&c'},
    });
    expect(req.query).toEqual({q: 'a b&c'});
  });

  it('lowercases headers and joins repeated ones', () => {
    const {headers} = toLambdaRequest(event);
    expect(headers['content-type']).toBe('application/json');
    expect(headers['x-one']).toBe('a');
    expect(headers['x-many']).toBe('a, b');
  });

  it('parses JSON bodies, base64 encoded or not', () => {
    expect(toLambdaRequest(event).body).toEqual({name: 'bolt'});
    const encoded = toLambdaRequest({
      ...event,
      body: Buffer.from('{"name":"nut"}').toString('base64'),
      isBase64Encoded: true,
    });
    expect(encoded.body).toEqual({name: 'nut'});
  });

  it('accepts +json content types', () => {
    const req = toLambdaRequest({
      ...event,
      headers: {'content-type': 'application/merge-patch+json; charset=utf-8'},
    });
    expect(req.body).toEqual({name: 'bolt'});
  });

  it('leaves other bodies unparsed, as express.json() does', () => {
    const req = toLambdaRequest({
      ...event,
      headers: {'content-type': 'application/x-www-form-urlencoded'},
      body: 'a=1',
    });
    expect(req.body).toBeUndefined();
    expect(req.rawBody).toBe('a=1');
  });

  it('parses a JSON object sent without a content type', () => {
    expect(toLambdaRequest({...event, headers: {}}).body).toEqual({
      name: 'bolt',
    });
    const text = toLambdaRequest({...event, headers: {}, body: 'plain {'});
    expect(text.body).toBeUndefined();
    expect(text.rawBody).toBe('plain {');
    expect(
      toLambdaRequest({...event, headers: {}, body: '123'}).body
    ).toBeUndefined();
  });

  it('warns once per content type about unparsed bodies', () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    const send = () =>
      toLambdaRequest({
        ...event,
        headers: {'content-type': 'text/x-unparsed'},
        body: 'secret',
      });
    send();
    send();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toEqual({contentType: 'text/x-unparsed'});
    warn.mockRestore();
  });

  it('rejects malformed JSON with a 400', () => {
    let error: unknown;
    try {
      toLambdaRequest({...event, body: '{nope'});
    } catch (caught) {
      error = caught;
    }
    expect(isHttpError(error) && error.status).toBe(400);
  });
});

describe('toLambdaRequest (HTTP API, payload 2.0)', () => {
  const event = {
    version: '2.0',
    rawPath: '/widgets',
    rawQueryString: 'price[$gt]=5&tag=a&tag=b',
    cookies: ['a=1', 'b=2'],
    headers: {'content-type': 'application/json'},
    requestContext: {http: {method: 'GET'}},
  };

  it('reads the method from the request context and the raw query string', () => {
    const req = toLambdaRequest(event);
    expect(req.method).toBe('GET');
    expect(req.path).toBe('/widgets');
    expect(req.query).toEqual({price: {$gt: '5'}, tag: ['a', 'b']});
    expect(req.body).toBeUndefined();
  });

  it('puts cookies back into the cookie header', () => {
    expect(toLambdaRequest(event).headers.cookie).toBe('a=1; b=2');
  });
});

describe('getAuthorizerClaims', () => {
  it.each([
    ['REST Cognito', {claims: {sub: 'a'}}, {sub: 'a'}],
    ['HTTP JWT', {jwt: {claims: {sub: 'b'}, scopes: null}}, {sub: 'b'}],
    ['HTTP Lambda', {lambda: {userId: 'c'}}, {userId: 'c'}],
    [
      'REST Lambda',
      {principalId: 'd', userId: 'd', integrationLatency: 3},
      {principalId: 'd', userId: 'd'},
    ],
  ])('reads %s authorizers', (_, authorizer, claims) => {
    expect(getAuthorizerClaims(authorizer)).toEqual(claims);
  });

  it('returns undefined without an authorizer', () => {
    expect(getAuthorizerClaims(undefined)).toBeUndefined();
    expect(getAuthorizerClaims({integrationLatency: 0})).toBeUndefined();
  });
});

describe('corsHeaders', () => {
  const req = (headers: Record<string, string>, method = 'GET') => ({
    headers,
    method,
  });

  it('sends nothing when CORS is off', () => {
    expect(corsHeaders(undefined, req({origin: 'https://a.test'}))).toEqual({});
  });

  it("allows any origin with true or '*'", () => {
    expect(corsHeaders(true, req({}))).toEqual({
      'access-control-allow-origin': '*',
    });
  });

  it('echoes listed origins only', () => {
    const cors = {origin: ['https://a.test']};
    expect(corsHeaders(cors, req({origin: 'https://a.test'}))).toEqual({
      'access-control-allow-origin': 'https://a.test',
      vary: 'Origin',
    });
    expect(corsHeaders(cors, req({origin: 'https://evil.test'}))).toEqual({});
  });

  it("echoes the origin instead of '*' when credentials are allowed", () => {
    expect(
      corsHeaders({credentials: true}, req({origin: 'https://a.test'}))
    ).toMatchObject({
      'access-control-allow-origin': 'https://a.test',
      'access-control-allow-credentials': 'true',
    });
  });

  it('answers preflight requests', () => {
    const preflight = req(
      {
        origin: 'https://a.test',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type',
      },
      'OPTIONS'
    );
    expect(isPreflight(preflight)).toBe(true);
    expect(corsHeaders({maxAge: 600}, preflight)).toMatchObject({
      'access-control-allow-methods': 'GET,HEAD,PUT,PATCH,POST,DELETE',
      'access-control-allow-headers': 'authorization,content-type',
      'access-control-max-age': '600',
    });
  });
});

describe('toResult', () => {
  it('serialises bodies the way res.send does', () => {
    expect(toResult(200, {a: 1})).toEqual({
      statusCode: 200,
      headers: {'content-type': 'application/json; charset=utf-8'},
      body: '{"a":1}',
    });
    expect(toResult(200, 'hi').headers['content-type']).toMatch(/text\/html/);
    expect(toResult(204, undefined).body).toBe('');
  });
});
