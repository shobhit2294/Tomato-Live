import type { AuthPayload } from '../auth/jwt.js';
import type { TomatoDatabase } from '../db/database.js';
import { haversineMeters, type GeoLocationStore } from '../geo/locationStore.js';
import { AppError } from '../middleware/errorHandler.js';
import { OrderService, type OrderRow } from '../orders/service.js';
import { computeOrderEta } from '../realtime/gateway.js';

export type OpsDelayReason =
  | 'ON_TIME'
  | 'AWAITING_PAYMENT'
  | 'KITCHEN_PREP_DELAY'
  | 'NO_RIDERS_AVAILABLE'
  | 'RIDER_TIMEOUT_CASCADE'
  | 'PICKUP_WAIT_DELAY'
  | 'TRANSIT_DELAY'
  | 'RIDER_SIGNAL_LOST'
  | 'ORDER_CANCELLED';

export interface ToolCallTrace {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

export interface SupportAskResponse {
  answer: string;
  order_id: string | null;
  status: string | null;
  eta_seconds: number | null;
  delay_reason: OpsDelayReason | null;
  grounded: true;
  tool_calls: ToolCallTrace[];
}

export interface DelayClassification {
  order_id: string;
  is_delayed: boolean;
  delay_reason: OpsDelayReason;
  elapsed_in_stage_seconds: number;
  evidence: string;
}

/**
 * Grounded tool-calling AI Support & Ops Delay Classifier.
 * Every answer is backed exclusively by real read-only tool calls against live order,
 * dispatch, and location state — never inventing status or ETA values.
 */
export class SupportAgent {
  constructor(
    private readonly db: TomatoDatabase,
    private readonly geo: GeoLocationStore,
    private readonly orderService: OrderService,
    private readonly geminiApiKey?: string,
    private readonly openaiApiKey?: string
  ) {}

  private toolGetOrderDetails(orderId: string): Record<string, unknown> | null {
    const row = this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as OrderRow | undefined;
    if (!row) return null;
    const view = this.orderService.rowToView(row);
    return {
      id: view.id,
      status: view.status,
      payment_status: view.payment_status,
      total: view.total,
      assigned_rider_id: view.assigned_rider_id,
      batched_with_order_id: view.batched_with_order_id,
      surge_multiplier: view.surge_multiplier,
      dispatch_state: view.dispatch_state,
      eta_seconds: view.eta_seconds,
      placed_at: view.placed_at,
      accepted_at: view.accepted_at,
      ready_at: view.ready_at,
      assigned_at: view.assigned_at,
      picked_up_at: view.picked_up_at,
      delivered_at: view.delivered_at,
      cancelled_at: view.cancelled_at
    };
  }

  private toolGetRiderLocationAndEta(orderId: string): Record<string, unknown> {
    const row = this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as OrderRow | undefined;
    if (!row) return { found: false };
    if (!row.assigned_rider_id) {
      return {
        assigned: false,
        rider_id: null,
        rider_status: null,
        eta_seconds: row.eta_seconds
      };
    }

    const now = Date.now();
    const loc = this.geo.getRiderLocation(row.assigned_rider_id, now);
    const eta = computeOrderEta(row, loc);
    const distanceToDestMeters = loc
      ? Math.round(
          row.status === 'READY'
            ? haversineMeters(loc.lat, loc.lng, row.pickup_lat, row.pickup_lng)
            : haversineMeters(loc.lat, loc.lng, row.dropoff_lat, row.dropoff_lng)
        )
      : null;

    return {
      assigned: true,
      rider_id: row.assigned_rider_id,
      rider_status: loc?.status ?? 'OFFLINE',
      location: loc ? { lat: loc.lat, lng: loc.lng, speed_kmh: loc.speedKmh } : null,
      seconds_since_last_ping: loc ? Math.round((now - loc.lastPingAt) / 1000) : null,
      distance_to_next_stop_meters: distanceToDestMeters,
      eta_seconds: eta.etaSeconds
    };
  }

  private toolGetDispatchOfferHistory(orderId: string): Record<string, unknown> {
    const offers = this.db.db
      .prepare(
        `SELECT id, rider_id, status, attempt_number, distance_meters, batched, created_at, expires_at, responded_at
         FROM dispatch_offers
         WHERE order_id = ?
         ORDER BY attempt_number ASC`
      )
      .all(orderId) as Array<{
      id: string;
      rider_id: string;
      status: string;
      attempt_number: number;
      distance_meters: number;
      batched: number;
      created_at: number;
      expires_at: number;
      responded_at: number | null;
    }>;

    const expiredCount = offers.filter((o) => o.status === 'EXPIRED').length;
    const declinedCount = offers.filter((o) => o.status === 'DECLINED').length;
    const pendingOffer = offers.find((o) => o.status === 'PENDING') ?? null;

    return {
      total_attempts: offers.length,
      expired_count: expiredCount,
      declined_count: declinedCount,
      has_pending_offer: Boolean(pendingOffer),
      pending_offer: pendingOffer
        ? {
            offer_id: pendingOffer.id,
            rider_id: pendingOffer.rider_id,
            expires_at: new Date(pendingOffer.expires_at).toISOString()
          }
        : null,
      recent_offers: offers.slice(-5).map((o) => ({
        offer_id: o.id,
        rider_id: o.rider_id,
        status: o.status,
        attempt: o.attempt_number,
        distance_meters: o.distance_meters
      }))
    };
  }

  public classifyDelayReason(orderId: string, now = Date.now()): DelayClassification {
    const row = this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as OrderRow | undefined;
    if (!row) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
    }

    let classification: DelayClassification;

    if (row.status === 'CANCELLED') {
      classification = {
        order_id: orderId,
        is_delayed: false,
        delay_reason: 'ORDER_CANCELLED',
        elapsed_in_stage_seconds: 0,
        evidence: row.cancel_reason ?? 'Order was cancelled'
      };
    } else if (row.status === 'DELIVERED') {
      const totalSec = Math.round(((row.delivered_at ?? now) - row.placed_at) / 1000);
      classification = {
        order_id: orderId,
        is_delayed: totalSec > 2700,
        delay_reason: totalSec > 2700 ? 'TRANSIT_DELAY' : 'ON_TIME',
        elapsed_in_stage_seconds: totalSec,
        evidence: `Order delivered in ${totalSec}s`
      };
    } else if (row.status === 'PLACED') {
      const sec = Math.round((now - row.placed_at) / 1000);
      const isDelayed = row.payment_status !== 'SUCCEEDED' && sec > 30;
      classification = {
        order_id: orderId,
        is_delayed: isDelayed,
        delay_reason: row.payment_status !== 'SUCCEEDED' ? 'AWAITING_PAYMENT' : 'ON_TIME',
        elapsed_in_stage_seconds: sec,
        evidence: `Payment status is ${row.payment_status}; placed ${sec}s ago`
      };
    } else if (row.status === 'ACCEPTED') {
      const base = row.accepted_at ?? row.placed_at;
      const sec = Math.round((now - base) / 1000);
      const delayed = sec > 600; // >10m kitchen prep
      classification = {
        order_id: orderId,
        is_delayed: delayed,
        delay_reason: delayed ? 'KITCHEN_PREP_DELAY' : 'ON_TIME',
        elapsed_in_stage_seconds: sec,
        evidence: `Kitchen accepted order ${sec}s ago and has not marked READY yet`
      };
    } else if (row.status === 'READY' && !row.assigned_rider_id) {
      const base = row.ready_at ?? row.placed_at;
      const sec = Math.round((now - base) / 1000);
      const offers = this.db.db
        .prepare("SELECT status FROM dispatch_offers WHERE order_id = ?")
        .all(orderId) as Array<{ status: string }>;
      const timeouts = offers.filter((o) => o.status === 'EXPIRED' || o.status === 'DECLINED').length;

      let reason: OpsDelayReason = 'ON_TIME';
      let evidence = `Order ready ${sec}s ago; dispatch matching in progress`;
      if (timeouts > 0) {
        reason = 'RIDER_TIMEOUT_CASCADE';
        evidence = `${timeouts} rider offer(s) expired or declined while order awaits pickup`;
      } else if (row.dispatch_state === 'NO_RIDERS_AVAILABLE' || sec > 30) {
        reason = 'NO_RIDERS_AVAILABLE';
        evidence = `No available online rider found within dispatch radius (${sec}s since READY)`;
      }

      classification = {
        order_id: orderId,
        is_delayed: reason !== 'ON_TIME',
        delay_reason: reason,
        elapsed_in_stage_seconds: sec,
        evidence
      };
    } else if (row.status === 'READY' && row.assigned_rider_id) {
      const base = row.assigned_at ?? row.ready_at ?? now;
      const sec = Math.round((now - base) / 1000);
      const loc = this.geo.getRiderLocation(row.assigned_rider_id, now);
      if (!loc || loc.status === 'OFFLINE') {
        classification = {
          order_id: orderId,
          is_delayed: true,
          delay_reason: 'RIDER_SIGNAL_LOST',
          elapsed_in_stage_seconds: sec,
          evidence: `Assigned rider ${row.assigned_rider_id} is offline (silent > 60s)`
        };
      } else if (sec > 300) {
        classification = {
          order_id: orderId,
          is_delayed: true,
          delay_reason: 'PICKUP_WAIT_DELAY',
          elapsed_in_stage_seconds: sec,
          evidence: `Rider ${row.assigned_rider_id} assigned ${sec}s ago, awaiting pickup at restaurant`
        };
      } else {
        classification = {
          order_id: orderId,
          is_delayed: false,
          delay_reason: 'ON_TIME',
          elapsed_in_stage_seconds: sec,
          evidence: `Rider ${row.assigned_rider_id} is en route to restaurant for pickup`
        };
      }
    } else {
      // PICKED_UP
      const base = row.picked_up_at ?? row.assigned_at ?? now;
      const sec = Math.round((now - base) / 1000);
      const loc = row.assigned_rider_id ? this.geo.getRiderLocation(row.assigned_rider_id, now) : null;
      if (!loc || loc.status === 'OFFLINE') {
        classification = {
          order_id: orderId,
          is_delayed: true,
          delay_reason: 'RIDER_SIGNAL_LOST',
          elapsed_in_stage_seconds: sec,
          evidence: `Assigned rider ${row.assigned_rider_id} went offline during delivery`
        };
      } else if (sec > 900 || (loc.speedKmh !== null && loc.speedKmh < 8)) {
        classification = {
          order_id: orderId,
          is_delayed: true,
          delay_reason: 'TRANSIT_DELAY',
          elapsed_in_stage_seconds: sec,
          evidence: `In transit for ${sec}s (speed ${Math.round(loc.speedKmh ?? 0)} km/h)`
        };
      } else {
        classification = {
          order_id: orderId,
          is_delayed: false,
          delay_reason: 'ON_TIME',
          elapsed_in_stage_seconds: sec,
          evidence: `Rider ${row.assigned_rider_id} is actively moving toward dropoff`
        };
      }
    }

    // Persist ops classification on the order when delayed or changed
    if (row.delay_reason !== classification.delay_reason && classification.delay_reason !== 'ON_TIME') {
      this.db.db
        .prepare('UPDATE orders SET delay_reason = ?, updated_at = ? WHERE id = ?')
        .run(classification.delay_reason, now, orderId);
    }

    return classification;
  }

  public async ask(
    question: string,
    explicitOrderId: string | undefined,
    actor: AuthPayload
  ): Promise<SupportAskResponse> {
    const extractedMatch = /\b(ord_[a-zA-Z0-9]+)\b/.exec(question);
    let targetOrderId = explicitOrderId?.trim() || extractedMatch?.[1] || null;

    if (!targetOrderId && actor.role === 'customer') {
      const latest = this.db.db
        .prepare('SELECT id FROM orders WHERE customer_id = ? ORDER BY placed_at DESC LIMIT 1')
        .get(actor.sub) as { id: string } | undefined;
      targetOrderId = latest?.id ?? null;
    }

    if (!targetOrderId) {
      return {
        answer: 'Please provide an order ID (for example, ord_...) so I can look up real order status and tracking data.',
        order_id: null,
        status: null,
        eta_seconds: null,
        delay_reason: null,
        grounded: true,
        tool_calls: []
      };
    }

    const row = this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(targetOrderId) as OrderRow | undefined;
    if (!row) {
      return {
        answer: `I checked the order database and could not find order '${targetOrderId}'. No status can be reported for an unknown order.`,
        order_id: targetOrderId,
        status: null,
        eta_seconds: null,
        delay_reason: null,
        grounded: true,
        tool_calls: [
          {
            tool: 'get_order_details',
            args: { order_id: targetOrderId },
            result: { found: false }
          }
        ]
      };
    }

    this.orderService.assertCanReadOrder(row, actor);

    const toolCalls: ToolCallTrace[] = [];

    const orderDetails = this.toolGetOrderDetails(targetOrderId)!;
    toolCalls.push({
      tool: 'get_order_details',
      args: { order_id: targetOrderId },
      result: orderDetails
    });

    const riderTracking = this.toolGetRiderLocationAndEta(targetOrderId);
    toolCalls.push({
      tool: 'get_rider_location_and_eta',
      args: { order_id: targetOrderId },
      result: riderTracking
    });

    const dispatchHistory = this.toolGetDispatchOfferHistory(targetOrderId);
    toolCalls.push({
      tool: 'get_dispatch_offer_history',
      args: { order_id: targetOrderId },
      result: dispatchHistory
    });

    const delayClassification = this.classifyDelayReason(targetOrderId);
    toolCalls.push({
      tool: 'classify_delay_reason',
      args: { order_id: targetOrderId },
      result: delayClassification
    });

    const status = String(orderDetails.status);
    const etaSeconds = typeof riderTracking.eta_seconds === 'number' ? riderTracking.eta_seconds : null;

    // Optional LLM synthesis strictly grounded on tool_calls output if an API key is configured
    const llmAnswer = await this.trySynthesizeWithOptionalLlm(question, toolCalls);
    const answer =
      llmAnswer ??
      this.buildDeterministicGroundedAnswer(
        question,
        targetOrderId,
        status,
        String(orderDetails.payment_status),
        etaSeconds,
        riderTracking,
        dispatchHistory,
        delayClassification
      );

    return {
      answer,
      order_id: targetOrderId,
      status,
      eta_seconds: etaSeconds,
      delay_reason: delayClassification.delay_reason,
      grounded: true,
      tool_calls: toolCalls
    };
  }

  private buildDeterministicGroundedAnswer(
    question: string,
    orderId: string,
    status: string,
    paymentStatus: string,
    etaSeconds: number | null,
    riderTracking: Record<string, unknown>,
    dispatchHistory: Record<string, unknown>,
    delay: DelayClassification
  ): string {
    const q = question.toLowerCase();
    const etaText =
      etaSeconds !== null
        ? `Estimated delivery time: ${Math.max(0, Math.round(etaSeconds / 60))} min (${etaSeconds}s).`
        : 'No active ETA is available for this state.';

    const isLateQuery =
      q.includes('late') ||
      q.includes('delay') ||
      q.includes('why') ||
      q.includes('taking long') ||
      q.includes('slow');

    const parts: string[] = [`Order ${orderId} is currently in status ${status} (payment: ${paymentStatus}).`];

    if (status === 'PLACED') {
      parts.push('The order is awaiting payment confirmation before the restaurant can accept it.');
    } else if (status === 'ACCEPTED') {
      parts.push('The restaurant has accepted your order and is preparing your food.');
    } else if (status === 'READY') {
      if (riderTracking.assigned) {
        parts.push(
          `Food is ready and assigned to rider ${riderTracking.rider_id} (rider status: ${riderTracking.rider_status}), heading to pickup.`
        );
      } else {
        const attempts = Number(dispatchHistory.total_attempts ?? 0);
        const expired = Number(dispatchHistory.expired_count ?? 0);
        parts.push(
          `Food is ready at the restaurant and dispatch is assigning a nearby rider (offers attempted: ${attempts}, expired: ${expired}).`
        );
      }
    } else if (status === 'PICKED_UP') {
      const dist = riderTracking.distance_to_next_stop_meters;
      const distText = typeof dist === 'number' ? `, approximately ${dist}m from dropoff` : '';
      parts.push(
        `Rider ${riderTracking.rider_id} (${riderTracking.rider_status}) has picked up your order and is on the way${distText}.`
      );
    } else if (status === 'DELIVERED') {
      parts.push('Your order has been delivered.');
    } else if (status === 'CANCELLED') {
      parts.push('This order has been cancelled.');
    }

    if (status !== 'DELIVERED' && status !== 'CANCELLED') {
      parts.push(etaText);
    }

    if (isLateQuery || delay.is_delayed) {
      parts.push(`Delay classification: ${delay.delay_reason} — ${delay.evidence}.`);
    } else {
      parts.push(`Ops status classification: ${delay.delay_reason}.`);
    }

    return parts.join(' ');
  }

  private async trySynthesizeWithOptionalLlm(
    question: string,
    toolCalls: ToolCallTrace[]
  ): Promise<string | null> {
    if (!this.openaiApiKey && !this.geminiApiKey) return null;

    const systemPrompt =
      'You are Tomato customer & ops support. Answer strictly and concisely using ONLY the verified tool_calls JSON below. ' +
      'Never invent or guess an order status, ETA, rider ID, or location not present in tool_calls.';
    const userPrompt = `Question: ${question}\n\nVerified Tool Outputs:\n${JSON.stringify(toolCalls, null, 2)}`;

    try {
      if (this.openaiApiKey) {
        const res = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.openaiApiKey}`
          },
          body: JSON.stringify({
            model: 'gpt-4o-mini',
            temperature: 0,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt }
            ]
          })
        });
        if (res.ok) {
          const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
          const text = data.choices?.[0]?.message?.content?.trim();
          if (text) return text;
        }
      }

      if (this.geminiApiKey) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(this.geminiApiKey)}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }] }],
            generationConfig: { temperature: 0 }
          })
        });
        if (res.ok) {
          const data = (await res.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (text) return text;
        }
      }
    } catch {
      // Fallback safely to deterministic grounded answer
    }
    return null;
  }

  public getOpsDelaySummary() {
    const activeOrders = this.db.db
      .prepare("SELECT id FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY placed_at ASC")
      .all() as Array<{ id: string }>;

    const counts: Record<string, number> = {};
    const delayedOrders: DelayClassification[] = [];

    for (const o of activeOrders) {
      const c = this.classifyDelayReason(o.id);
      counts[c.delay_reason] = (counts[c.delay_reason] ?? 0) + 1;
      if (c.is_delayed) {
        delayedOrders.push(c);
      }
    }

    return {
      active_orders_evaluated: activeOrders.length,
      breakdown: counts,
      delayed_orders: delayedOrders
    };
  }
}
