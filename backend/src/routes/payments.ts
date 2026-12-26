import express, { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../middleware/errorHandler.js';
import { verifyWebhookSignature, type PaymentWebhookService } from '../payments/webhook.js';

const webhookBodySchema = z.object({
  id: z.string().trim().min(1),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().trim().min(1),
    amount: z.number().finite().positive()
  })
});

export function createPaymentsRouter(
  paymentService: PaymentWebhookService,
  webhookSecret: string,
  toleranceSec: number
): Router {
  const router = Router();

  router.post(
    '/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
    (req, res, next) => {
      try {
        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));

        if (rawBody.length === 0) {
          throw new AppError(400, 'INVALID_BODY', 'Webhook request body cannot be empty');
        }

        const signatureHeader = req.header('x-signature');
        // Verify cryptographic signature and replay window on exact raw body bytes
        verifyWebhookSignature(rawBody, signatureHeader, webhookSecret, toleranceSec);

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody.toString('utf8'));
        } catch {
          throw new AppError(400, 'INVALID_JSON', 'Malformed JSON webhook body');
        }

        const parsed = webhookBodySchema.safeParse(parsedJson);
        if (!parsed.success) {
          throw parsed.error;
        }

        const result = paymentService.processWebhook(rawBody, signatureHeader, parsed.data);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
