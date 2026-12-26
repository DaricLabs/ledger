import type { ServerResponse } from 'node:http';

export function sendJson(
  response: ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  response.end(body);
}

/** The error body of every Daric Ledger service. */
export function sendError(
  response: ServerResponse,
  status: number,
  errorCode: string,
  errorMessage: string,
  headers: Record<string, string> = {},
): void {
  sendJson(response, status, JSON.stringify({ errorCode, errorMessage }), headers);
}
