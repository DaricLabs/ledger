import { Agent, request } from 'node:https';
import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import {
  encodeSignAnchorRequest,
  MAX_SIGNER_MESSAGE_BYTES,
  parseSignedAnchor,
  SIGN_ANCHOR_PATH,
  type ISignAnchorRequest,
  type ISignedAnchor,
} from '@ledger/anchoring';
import type { IAnchorSigner } from '../../application/ports/anchor-signer.port.js';
import { SignerRefusedError } from '../../domain/errors/signer-refused.error.js';
import { SignerUnavailableError } from '../../domain/errors/signer-unavailable.error.js';

/** Nest DI token for the {@link ISignerClientOptions}. */
export const SIGNER_CLIENT_OPTIONS = Symbol('SIGNER_CLIENT_OPTIONS');

export interface ISignerClientOptions {
  /** Origin of the signer, `https://host:port`. */
  readonly url: string;
  /** The worker's certificate and key (PEM). */
  readonly cert: string | Buffer;
  readonly key: string | Buffer;
  /** The only authority that the signer's certificate may come from (PEM). */
  readonly ca: string | Buffer;
  readonly timeoutMs: number;
  readonly maxConnections: number;
}

/** The status with which the signer answers "I will not sign this". */
const REFUSED = 422;

interface IAnswer {
  readonly status: number;
  readonly body: string;
}

/**
 * Calls the anchor signer over mutual TLS, keeping connections open between calls.
 *
 * It does not retry: the next sweep is the retry, and a signer may have signed
 * a request whose answer got lost.
 */
@Injectable()
export class HttpsAnchorSigner implements IAnchorSigner, OnApplicationShutdown {
  private readonly endpoint: URL;
  private readonly timeoutMs: number;
  private readonly agent: Agent;

  constructor(@Inject(SIGNER_CLIENT_OPTIONS) options: ISignerClientOptions) {
    this.endpoint = new URL(SIGN_ANCHOR_PATH, options.url);
    this.timeoutMs = options.timeoutMs;
    this.agent = new Agent({
      keepAlive: true,
      maxSockets: options.maxConnections,
      // The agent follows the server's keep-alive hint only when it has a timeout of its
      // own, and then it closes an idle connection before the signer does.
      timeout: 30_000,
      cert: options.cert,
      key: options.key,
      ca: options.ca,
      minVersion: 'TLSv1.3',
    });
  }

  async sign(anchorRequest: ISignAnchorRequest, signal: AbortSignal): Promise<ISignedAnchor> {
    const body = encodeSignAnchorRequest(anchorRequest);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);

    let answer: IAnswer;
    try {
      answer = await this.post(body, deadline);
    } catch (error) {
      const reason: unknown = deadline.aborted ? deadline.reason : error;
      throw new SignerUnavailableError(`No answer from the signer: ${messageOf(reason)}`, {
        cause: error,
      });
    }

    if (answer.status === 200) {
      try {
        return parseSignedAnchor(answer.body);
      } catch (error) {
        throw new SignerUnavailableError('The answer of the signer cannot be read', {
          cause: error,
        });
      }
    }
    const { errorCode, errorMessage } = readErrorBody(answer.body);
    // 422 is the signer's answer about this request. Every other status is about the signer
    // or the link to it, whatever the ledger.
    if (answer.status === REFUSED) {
      throw new SignerRefusedError(errorCode, errorMessage);
    }
    throw new SignerUnavailableError(
      `The signer answered ${answer.status} ${errorCode}: ${errorMessage}`,
    );
  }

  /** Runs after the poller has stopped, so no call is in progress. */
  onApplicationShutdown(): void {
    this.agent.destroy();
  }

  private post(body: string, signal: AbortSignal): Promise<IAnswer> {
    return new Promise((resolve, reject) => {
      const outgoing = request(
        this.endpoint,
        {
          method: 'POST',
          agent: this.agent,
          signal,
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          let size = 0;
          incoming.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_SIGNER_MESSAGE_BYTES) {
              outgoing.destroy(new Error('The answer is too large'));
              return;
            }
            chunks.push(chunk);
          });
          incoming.on('error', reject);
          incoming.on('end', () =>
            resolve({
              status: incoming.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  }
}

/** The error body of every Daric Ledger service, or placeholders for anything else. */
function readErrorBody(body: string): { errorCode: string; errorMessage: string } {
  try {
    const { errorCode, errorMessage } = JSON.parse(body) as Record<string, unknown>;
    if (typeof errorCode === 'string' && typeof errorMessage === 'string') {
      return { errorCode, errorMessage };
    }
  } catch {
    // Not JSON, for example a page of a proxy. Its text is not worth logging.
  }
  return { errorCode: 'UNKNOWN', errorMessage: 'no error message' };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
