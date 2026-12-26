import http from 'node:http';
import { URL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createTomatoApp } from './app.js';
import { verifyToken } from './auth/jwt.js';

const ctx = createTomatoApp();
const server = http.createServer(ctx.app);

// WebSocket realtime gateway at /ws/orders/:id/track?token=<jwt>
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  try {
    const reqUrl = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    const match = /^\/ws\/orders\/([^/]+)\/track$/.exec(reqUrl.pathname);
    if (!match) {
      socket.destroy();
      return;
    }

    const orderId = decodeURIComponent(match[1]);
    const authHeader = request.headers.authorization;
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const token = bearer || reqUrl.searchParams.get('token');
    if (!token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const actor = verifyToken(token, ctx.config.jwtSecret);
    const orderRow = ctx.orderService.getOrderRowOrThrow(orderId);
    ctx.orderService.assertCanReadOrder(orderRow, actor);

    wss.handleUpgrade(request, socket, head, (ws) => {
      const snapshot = ctx.orderService.buildTrackingPayload(orderRow, 'TRACKING_SNAPSHOT');
      ctx.realtime.subscribeWs(orderId, ws, snapshot);
    });
  } catch {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
  }
});

ctx.startBackground();

server.listen(ctx.config.port, () => {
  console.log(`Tomato Live API listening on http://localhost:${ctx.config.port}`);
  console.log(`OpenAPI docs available at http://localhost:${ctx.config.port}/docs`);
  console.log(`Eval hooks enabled: ${ctx.config.enableEvalHooks}`);
});

function gracefulShutdown() {
  wss.close();
  server.close(() => {
    ctx.shutdown();
    process.exit(0);
  });
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
