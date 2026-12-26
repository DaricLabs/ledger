import type { X509Certificate } from 'node:crypto';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import {
  encodeSignedAnchor,
  MAX_SIGNER_MESSAGE_BYTES,
  parseSignAnchorRequest,
  SIGN_ANCHOR_PATH,
  type AlgorithmRegistry,
  type ISignedAnchor,
} from '@ledger/anchoring';
import { clientCertificateFor } from '../../../core/http/client-certificate.js';
import { readBody } from '../../../core/http/read-body.js';
import { sendError, sendJson } from '../../../core/http/send-json.js';
import type { ILogger } from '../../../core/logging/logger.js';
import type { SignAnchorUseCase } from '../../application/use-cases/sign-anchor.use-case.js';
import { toSigningErrorResponse } from './signing-error-status.mapper.js';

export interface ISigningHandlerOptions {
  readonly signAnchor: SignAnchorUseCase;
  readonly algorithms: AlgorithmRegistry;
  readonly clientName: string;
  readonly logger: ILogger;
}

/** The one route of the signer: `POST /v1/anchors/sign`. */
export function createSigningHandler(options: ISigningHandlerOptions): RequestListener {
  return (request, response) => {
    handle(options, request, response).catch((error: unknown) => {
      // Expected only when the connection itself fails, for example the client leaves.
      options.logger.warn('request failed', { error });
      response.destroy();
    });
  };
}

async function handle(
  options: ISigningHandlerOptions,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const { clientName, logger } = options;

  // First of all: an unknown client learns nothing, not even which routes exist.
  const certificate = clientCertificateFor(request, clientName);
  if (!certificate) {
    logger.warn('client refused', { remoteAddress: request.socket.remoteAddress });
    sendError(response, 403, 'FORBIDDEN', 'This client may not use the signer');
    return;
  }
  if (request.url !== SIGN_ANCHOR_PATH) {
    sendError(response, 404, 'NOT_FOUND', 'Not found');
    return;
  }
  if (request.method !== 'POST') {
    sendError(response, 405, 'INVALID_REQUEST', 'Use POST', { allow: 'POST' });
    return;
  }
  // Media types are case-insensitive (RFC 9110, 8.3.1).
  const mediaType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    sendError(response, 415, 'INVALID_REQUEST', 'Send application/json');
    return;
  }

  const body = await readBody(request, MAX_SIGNER_MESSAGE_BYTES);
  if (!body) {
    sendError(response, 413, 'INVALID_REQUEST', 'The body is too large');
    return;
  }

  let anchor: ISignedAnchor;
  try {
    anchor = await options.signAnchor.execute(parseSignAnchorRequest(body.toString('utf8')));
  } catch (error) {
    const { status, errorCode, errorMessage } = toSigningErrorResponse(error);
    if (status >= 500) {
      logger.error('signing failed', { errorCode, error });
    } else {
      logger.warn('signing refused', { errorCode, reason: errorMessage });
    }
    sendError(response, status, errorCode, errorMessage);
    return;
  }

  // Logged before it is sent: every signature that leaves has a line.
  logSigned(logger, anchor, options.algorithms, certificate);
  sendJson(response, 200, encodeSignedAnchor(anchor));
}

/**
 * The audit trail of the key. A line here with no stored anchor of the same
 * digest means that a signature was asked for and then used somewhere else, or
 * that the worker failed before saving it.
 */
function logSigned(
  logger: ILogger,
  { header }: ISignedAnchor,
  algorithms: AlgorithmRegistry,
  certificate: X509Certificate,
): void {
  logger.audit('anchor signed', {
    organizationId: header.organizationId,
    ledgerId: header.ledgerId,
    fromSeq: header.fromSeq.toString(),
    toSeq: header.toSeq.toString(),
    keyId: header.keyId,
    signedAt: header.signedAt,
    digest: Buffer.from(header.digest(algorithms)).toString('hex'),
    clientCertificateSerial: certificate.serialNumber,
  });
}
