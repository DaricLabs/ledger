import { NodeAdapter } from '@nestjs/platform-node';
import type { NestNodeApplication } from '@nestjs/platform-node';

/**
 * Longest route parameter the app accepts, in characters of the raw URL.
 *
 * The adapter answers `414 URI Too Long` for a longer one, before any handler
 * or pipe runs, and its default of 100 is shorter than some valid values. The
 * limit counts the URL as the client sent it, so a value with percent-encoded
 * characters (`:` becomes `%3A`) is up to three times longer than its decoded
 * form. Raise it when a feature accepts longer parameters.
 */
export const MAX_ROUTE_PARAM_LENGTH = 1024;

/**
 * Creates the HTTP adapter of the app: Nest on `node:http`, with no Express.
 * `main.ts` and every test that builds an app use this one function, so tests
 * run on the settings of production.
 */
export function createNodeAdapter(): NodeAdapter {
  return new NodeAdapter({ maxParamLength: MAX_ROUTE_PARAM_LENGTH });
}

/**
 * Applies the settings that need the application object. Call it after
 * `NestFactory.create()` (or `createNestApplication()` in a test), before
 * `init()` or `listen()`.
 *
 * The JSON parser drops the `__proto__` and `constructor.prototype` keys of a
 * body and goes on with the rest, as the first versions of the app did. The
 * adapter's own default is to answer `400`, which would change the contract.
 */
export function configureNodeApp(app: NestNodeApplication): void {
  app.useBodyParser('json', { onProtoPoisoning: 'remove', onConstructorPoisoning: 'remove' });
}
