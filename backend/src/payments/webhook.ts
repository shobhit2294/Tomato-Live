import crypto from 'node:crypto';
import type { TomatoDatabase } from '../db/database.js';
import { AppError } from '../middleware/errorHandler.js';
import { OrderService, type OrderRow, type OrderView } from '../orders/service.js';
import { computeOrderEta, type RealtimeGateway } from '../realtime/gateway.js';
import type { GeoLocationStore } from '../geo/locationStore.js';

export interface ParsedSignature {
  timestampSec: number;
  v1Hex: string;
}

export interface WebhookEventPayload {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount: number;
  };
}

export function parseSignatureHeader(headerValue: string | undefined): ParsedSignature {
  if (!headerValue) {
    throw new AppError(401, 'MISSING_SIGNATURE', 'Missing X-Signature header');
  }

  let timestampStr = '';
  let v1Hex = '';

  for (const part of headerValue.split(',')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key === 't') timestampStr = val;
    if (key === 'v1') v1Hex = val;
  }

  const timestampSec = Number(timestampStr);
  if (!timestampStr || !Number.isInteger(timestampSec) || timestampSec <= 0 || !v1Hex) {
    throw new AppError(401, 'INVALID_SIGNATURE_FORMAT', 'Malformed X-Signature header');
  }

  if (!/^[a-f0-9]{64}$/i.test(v1Hex)) {
    throw new AppError(401, 'INVALID_SIGNATURE_FORMAT', 'Signature v1 must be a 64-char hex HMAC-SHA256');
  }

  return { timestampSec, v1Hex: v1Hex.toLowerCase() };
}

export function verifyWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  secret: string,
  toleranceSec: number,
  nowSec = Math.floor(Date.now() / 1000)
): ParsedSignature {
  const parsed = parseSignatureHeader(signatureHeader);

  if (Math.abs(nowSec - parsed.timestampSec) > toleranceSec) {
    throw new AppError(401, 'WEBHOOK_TIMESTAMP_EXPIRED', 'Webhook timestamp is outside allowed tolerance');
  }

  const rawUtf8 = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const signedPayload = `${parsed.timestampSec}.${rawUtf8}`;
  const expectedHex = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(parsed.v1Hex, 'hex');

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook HMAC signature verification failed');
  }

  return parsed;
}

export class PaymentWebhookService {
  constructor(
    private readonly db: TomatoDatabase,
    private readonly orderService: OrderService,
    private readonly geo: GeoLocationStore,
    private readonly realtime: RealtimeGateway,
    private readonly webhookSecret: string,
    private readonly toleranceSec: number
  ) {}

  public processWebhook(
    rawBody: Buffer | string,
    signatureHeader: string | undefined,
    payload: WebhookEventPayload
  ): { received: true; idempotent: boolean; order: OrderView } {
    verifyWebhookSignature(rawBody, signatureHeader, this.webhookSecret, this.toleranceSec);

    const payloadHash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ type: payload.type, data: payload.data }))
      .digest('hex');

    let updatedOrderRow: OrderRow | null = null;
    let idempotent = false;
    let emittedEventType: string | null = null;

    this.db.withImmediateTx(() => {
      const existingEvent = this.db.db
        .prepare('SELECT event_id, payload_hash, order_id FROM webhook_events WHERE event_id = ?')
        .get(payload.id) as { event_id: string; payload_hash: string; order_id: string } | undefined;

      if (existingEvent) {
        if (existingEvent.payload_hash !== payloadHash) {
          throw new AppError(
            409,
            'WEBHOOK_CONFLICT',
            `Webhook event '${payload.id}' was already processed with a different payload`
          );
        }
        idempotent = true;
        updatedOrderRow = this.orderService.getOrderRowOrThrow(existingEvent.order_id);
        return;
      }

      const order = this.orderService.getOrderRowOrThrow(payload.data.order_id);
      const now = Date.now();

      this.db.db
        .prepare(
          `INSERT INTO webhook_events (event_id, event_type, order_id, payload_hash, processed_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(payload.id, payload.type, order.id, payloadHash, now);

      if (payload.type === 'payment.succeeded') {
        if (order.status === 'PLACED') {
          const eta = computeOrderEta({ ...order, status: 'ACCEPTED' }, null);
          this.db.db
            .prepare(
              `UPDATE orders
               SET payment_status = 'SUCCEEDED', status = 'ACCEPTED', accepted_at = ?,
                   delay_reason = NULL, eta_seconds = ?, eta_updated_at = ?, updated_at = ?
               WHERE id = ?`
            )
            .run(now, eta.etaSeconds, now, now, order.id);

          this.orderService.appendOrderEvent(order.id, 'PAYMENT_SUCCEEDED', 'payment_provider', 'system', {
            webhook_event_id: payload.id,
            amount: payload.data.amount
          });
          this.orderService.appendOrderEvent(order.id, 'ORDER_ACCEPTED', 'payment_provider', 'system', {
            via: 'payment.succeeded'
          });
          emittedEventType = 'ORDER_ACCEPTED';
        } else if (order.status === 'CANCELLED') {
          this.db.db
            .prepare(`UPDATE orders SET payment_status = 'REFUNDED', updated_at = ? WHERE id = ?`)
            .run(now, order.id);
          this.orderService.appendOrderEvent(
            order.id,
            'PAYMENT_SUCCEEDED_ON_CANCELLED_ORDER',
            'payment_provider',
            'system',
            { webhook_event_id: payload.id, amount: payload.data.amount }
          );
        } else {
          this.db.db
            .prepare(`UPDATE orders SET payment_status = 'SUCCEEDED', updated_at = ? WHERE id = ?`)
            .run(now, order.id);
          this.orderService.appendOrderEvent(order.id, 'PAYMENT_SUCCEEDED', 'payment_provider', 'system', {
            webhook_event_id: payload.id,
            amount: payload.data.amount
          });
        }
      } else if (payload.type === 'payment.failed') {
        if (order.status === 'PLACED') {
          this.db.db
            .prepare(
              `UPDATE orders
               SET payment_status = 'FAILED', delay_reason = 'AWAITING_PAYMENT', updated_at = ?
               WHERE id = ?`
            )
            .run(now, order.id);
        }
        this.orderService.appendOrderEvent(order.id, 'PAYMENT_FAILED', 'payment_provider', 'system', {
          webhook_event_id: payload.id,
          amount: payload.data.amount
        });
        emittedEventType = 'PAYMENT_FAILED';
      }

      updatedOrderRow = this.orderService.getOrderRowOrThrow(order.id);
    });

    if (!updatedOrderRow) {
      throw new AppError(500, 'INTERNAL_ERROR', 'Failed to process payment webhook');
    }

    if (!idempotent && emittedEventType) {
      this.realtime.publishOrderUpdate(
        this.orderService.buildTrackingPayload(updatedOrderRow, emittedEventType)
      );
    }

    return {
      received: true,
      idempotent,
      order: this.orderService.rowToView(updatedOrderRow)
    };
  }
}
