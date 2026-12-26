import type { UserRole } from '../auth/jwt.js';
import { AppError } from '../middleware/errorHandler.js';
import type { OrderStatus } from '../realtime/gateway.js';

export interface OrderStateRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REFUNDED';
}

export interface TransitionCheckResult {
  noOp: boolean;
}

const VALID_TARGETS: ReadonlyArray<OrderStatus> = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED'
];

export function isOrderStatus(value: string): value is OrderStatus {
  return VALID_TARGETS.includes(value as OrderStatus);
}

/**
 * Validates state machine legality, payment preconditions, and actor role ownership.
 */
export function assertLegalOrderTransition(
  order: OrderStateRecord,
  targetStatus: OrderStatus,
  actorRole: UserRole,
  actorId: string
): TransitionCheckResult {
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      `Order ${order.id} is already in terminal state ${order.status} and cannot transition to ${targetStatus}`
    );
  }

  if (targetStatus === 'PLACED') {
    throw new AppError(409, 'INVALID_STATE_TRANSITION', `Cannot transition order back to PLACED`);
  }

  if (targetStatus === 'ACCEPTED') {
    if (actorRole !== 'restaurant' && actorRole !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only the restaurant or admin can accept an order');
    }
    if (actorRole === 'restaurant' && order.restaurant_id !== actorId) {
      throw new AppError(403, 'FORBIDDEN', 'Restaurant does not own this order');
    }
    if (order.payment_status !== 'SUCCEEDED') {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order cannot be accepted before payment succeeds'
      );
    }
    if (order.status === 'ACCEPTED') {
      return { noOp: true };
    }
    if (order.status !== 'PLACED') {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot transition order from ${order.status} to ACCEPTED`
      );
    }
    return { noOp: false };
  }

  if (targetStatus === 'READY') {
    if (actorRole !== 'restaurant' && actorRole !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only the restaurant or admin can mark an order READY');
    }
    if (actorRole === 'restaurant' && order.restaurant_id !== actorId) {
      throw new AppError(403, 'FORBIDDEN', 'Restaurant does not own this order');
    }
    if (order.status !== 'ACCEPTED') {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot transition order from ${order.status} to READY; must be ACCEPTED first`
      );
    }
    return { noOp: false };
  }

  if (targetStatus === 'PICKED_UP') {
    if (actorRole !== 'rider' && actorRole !== 'restaurant' && actorRole !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider, restaurant, or admin can mark PICKED_UP');
    }
    if (actorRole === 'restaurant' && order.restaurant_id !== actorId) {
      throw new AppError(403, 'FORBIDDEN', 'Restaurant does not own this order');
    }
    if (actorRole === 'rider' && order.assigned_rider_id !== actorId) {
      throw new AppError(403, 'FORBIDDEN', 'Rider is not assigned to this order');
    }
    if (order.status !== 'READY') {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot transition order from ${order.status} to PICKED_UP`
      );
    }
    if (!order.assigned_rider_id) {
      throw new AppError(409, 'RIDER_NOT_ASSIGNED', 'Cannot pick up order before a rider is assigned');
    }
    return { noOp: false };
  }

  if (targetStatus === 'DELIVERED') {
    if (actorRole !== 'rider' && actorRole !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider or admin can mark DELIVERED');
    }
    if (actorRole === 'rider' && order.assigned_rider_id !== actorId) {
      throw new AppError(403, 'FORBIDDEN', 'Rider is not assigned to this order');
    }
    if (order.status !== 'PICKED_UP') {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot transition order from ${order.status} to DELIVERED; must be PICKED_UP first`
      );
    }
    return { noOp: false };
  }

  if (targetStatus === 'CANCELLED') {
    if (actorRole === 'customer' && order.customer_id !== actorId) {
      throw new AppError(403, 'FORBIDDEN', 'Customer does not own this order');
    }
    if (actorRole === 'restaurant' && order.restaurant_id !== actorId) {
      throw new AppError(403, 'FORBIDDEN', 'Restaurant does not own this order');
    }
    if (actorRole === 'rider') {
      throw new AppError(403, 'FORBIDDEN', 'Riders cannot cancel customer orders');
    }
    if (order.status === 'PICKED_UP') {
      throw new AppError(
        409,
        'ORDER_NOT_CANCELLABLE',
        'Order cannot be cancelled after pickup (PICKED_UP)'
      );
    }
    // PLACED, ACCEPTED, READY are cancellable
    return { noOp: false };
  }

  throw new AppError(400, 'INVALID_STATUS', `Unsupported status ${targetStatus}`);
}
