import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type Express } from 'express';
import swaggerUi from 'swagger-ui-express';
import { loadConfig, type AppConfig } from './config.js';
import { TomatoDatabase } from './db/database.js';
import { DispatchWorker } from './dispatch/worker.js';
import { buildOpenApiSpec } from './docs/openapi.js';
import { GeoLocationStore } from './geo/locationStore.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { OrderService } from './orders/service.js';
import { PaymentWebhookService } from './payments/webhook.js';
import { RealtimeGateway } from './realtime/gateway.js';
import { createAuthRouter } from './routes/auth.js';
import { createEvalRouter } from './routes/eval.js';
import { createOpsRouter } from './routes/ops.js';
import { createOrdersRouter } from './routes/orders.js';
import { createPaymentsRouter } from './routes/payments.js';
import { createRidersRouter } from './routes/riders.js';
import { createSupportRouter } from './routes/support.js';
import { SupportAgent } from './support/agent.js';

export interface TomatoAppContext {
  app: Express;
  config: AppConfig;
  db: TomatoDatabase;
  geo: GeoLocationStore;
  realtime: RealtimeGateway;
  orderService: OrderService;
  dispatchWorker: DispatchWorker;
  paymentService: PaymentWebhookService;
  supportAgent: SupportAgent;
  startBackground: () => void;
  shutdown: () => void;
}

export function createTomatoApp(configOverrides: Partial<AppConfig> = {}): TomatoAppContext {
  const config = loadConfig(configOverrides);
  const db = new TomatoDatabase(config.dbPath);
  const realtime = new RealtimeGateway();

  const geo = new GeoLocationStore(db, config.riderOfflineMs, (offlinedRiderIds) => {
    for (const riderId of offlinedRiderIds) {
      realtime.publishOpsEvent({
        type: 'RIDER_OFFLINE',
        rider_id: riderId,
        timestamp: new Date().toISOString()
      });
    }
  });

  const orderService = new OrderService(db, geo, realtime);
  const dispatchWorker = new DispatchWorker(
    db,
    geo,
    orderService,
    realtime,
    config.offerTimeoutMs,
    config.dispatchRadiusMeters
  );
  const paymentService = new PaymentWebhookService(
    db,
    orderService,
    geo,
    realtime,
    config.paymentWebhookSecret,
    config.webhookTimestampToleranceSec
  );
  const supportAgent = new SupportAgent(
    db,
    geo,
    orderService,
    config.geminiApiKey,
    config.openaiApiKey
  );

  const app = express();
  const startedAt = Date.now();

  app.use(cors());
  // Mount payments webhook before express.json so exact raw bytes are preserved even without Content-Type: application/json
  app.use(
    '/api/payments',
    createPaymentsRouter(paymentService, config.paymentWebhookSecret, config.webhookTimestampToleranceSec)
  );
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      }
    })
  );

  const openApiSpec = buildOpenApiSpec();
  app.get('/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      uptime_seconds: Math.round((Date.now() - startedAt) / 1000),
      eval_hooks_enabled: config.enableEvalHooks,
      location_stats: geo.getStats(),
      dispatch_stats: dispatchWorker.getStats(),
      realtime_stats: realtime.getStats()
    });
  });

  app.use('/api/auth', createAuthRouter(db, config.jwtSecret, config.rateLimitEnabled));
  app.use(
    '/api/orders',
    createOrdersRouter(db, orderService, realtime, config.jwtSecret, config.rateLimitEnabled)
  );
  app.use(
    '/api/riders',
    createRidersRouter(
      db,
      geo,
      orderService,
      dispatchWorker,
      realtime,
      config.jwtSecret,
      config.rateLimitEnabled
    )
  );
  app.use('/api/support', createSupportRouter(supportAgent, config.jwtSecret, config.rateLimitEnabled));
  app.use(
    '/api/eval',
    createEvalRouter(db, config.jwtSecret, paymentService, config.paymentWebhookSecret, config.enableEvalHooks)
  );
  app.use('/api/ops', createOpsRouter(db, geo, orderService, dispatchWorker, realtime, supportAgent));

  // Serve built frontend static bundle if present (single-deployable frontend + backend)
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const frontendDist = [
    path.resolve(__dirname, '../../frontend/dist'),
    path.resolve(__dirname, '../../../frontend/dist')
  ].find((dir) => fs.existsSync(path.join(dir, 'index.html')));

  if (frontendDist) {
    app.use(express.static(frontendDist));
    app.get(/^\/(?!api|docs|openapi\.json).*/, (_req, res) => {
      res.sendFile(path.join(frontendDist, 'index.html'));
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  const startBackground = () => {
    geo.startBackgroundTasks();
    realtime.startHeartbeat();
    dispatchWorker.start();
  };

  const shutdown = () => {
    dispatchWorker.stop();
    geo.stopBackgroundTasks();
    realtime.stop();
    db.close();
  };

  return {
    app,
    config,
    db,
    geo,
    realtime,
    orderService,
    dispatchWorker,
    paymentService,
    supportAgent,
    startBackground,
    shutdown
  };
}
