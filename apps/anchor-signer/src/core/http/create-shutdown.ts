import type { Server, Socket } from 'node:net';

/**
 * Returns the function that stops the server: no new connections, requests in
 * progress get `graceMs` to finish, then every connection is cut. Call this
 * before `listen`.
 *
 * The raw connections are tracked here because `closeAllConnections` of an HTTPS
 * server does not know the ones still in the TLS handshake, and one of those
 * would keep the process alive until the handshake times out.
 */
export function createShutdown(server: Server, graceMs: number): () => void {
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  return () => {
    server.close();
    setTimeout(() => {
      for (const socket of sockets) {
        socket.destroy();
      }
    }, graceMs).unref();
  };
}
