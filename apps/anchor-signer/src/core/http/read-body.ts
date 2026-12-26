import type { IncomingMessage } from 'node:http';

/**
 * The request body, or `null` if it is longer than `maxBytes`. The rest of a
 * body that is too long is read and thrown away, so the answer still reaches
 * the client. The server's request timeout bounds how long that takes.
 */
export function readBody(request: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}
