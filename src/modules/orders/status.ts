import type { AuthUser } from '../../lib/auth.js';
import type { Db } from '../../db/pool.js';
import { AppError, conflict, forbidden, notFound } from '../../lib/errors.js';
import { enqueueDispatch, wakeWaitingOrders } from '../../workers/queue.js';
import { getOrderDetail, isUuid, recordOrderEvent, type OrderDetail } from './service.js';
import { allowedTargets, isTransitionAllowed, type OrderStatus } from './state.js';

interface LockedOrder {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: OrderStatus;
  payment_status: 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';
  rider_id: string | null;
}

export async function changeOrderStatus(
  client: Db,
  user: AuthUser,
  orderId: string,
  target: OrderStatus,
  reasonInput?: string,
): Promise<OrderDetail> {
  if (!isUuid(orderId)) throw notFound('Order');

  await client.begin(async (tx) => {
    const [order] = await tx<LockedOrder[]>`
      SELECT id, customer_id, restaurant_id, status, payment_status, rider_id
      FROM orders WHERE id = ${orderId}
      FOR UPDATE
    `;
    if (!order) throw notFound('Order');

    if (!isTransitionAllowed(order.status, target, user.role)) {
      throw conflict('INVALID_TRANSITION', `Cannot move order from ${order.status} to ${target}`, {
        current: order.status,
        target,
        allowed: allowedTargets(order.status, user.role),
      });
    }

    if (user.role === 'restaurant') {
      const [owned] = await tx`SELECT 1 FROM restaurants WHERE id = ${order.restaurant_id} AND user_id = ${user.userId}`;
      if (!owned) throw forbidden('This order belongs to a different restaurant');
    } else if (user.role === 'customer') {
      if (order.customer_id !== user.actorId) throw forbidden('This order belongs to a different customer');
    } else if (user.role === 'rider') {
      if (order.rider_id === null) {
        throw conflict('ORDER_NOT_ASSIGNED', 'The order has no assigned rider yet', { order_id: order.id });
      }
      if (order.rider_id !== user.actorId) throw forbidden('This order is assigned to a different rider');
    }

    const reason = typeof reasonInput === 'string' && reasonInput.trim() ? reasonInput.trim().slice(0, 300) : null;

    if (target === 'ACCEPTED') {
      if (order.payment_status !== 'PAID') {
        throw conflict('PAYMENT_REQUIRED', 'The order cannot be accepted until payment has succeeded', {
          payment_status: order.payment_status,
        });
      }
      await tx`
        UPDATE orders
        SET status = 'ACCEPTED', accepted_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE id = ${orderId}
      `;
      await recordOrderEvent(tx, orderId, 'status_changed', {
        event: 'status_changed',
        from: order.status,
        to: 'ACCEPTED',
        status: 'ACCEPTED',
        payment_status: order.payment_status,
        actor_role: user.role,
      });
      return;
    }

    if (target === 'READY') {
      await tx`
        UPDATE orders
        SET status = 'READY', ready_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE id = ${orderId}
      `;
      await recordOrderEvent(tx, orderId, 'status_changed', {
        event: 'status_changed',
        from: order.status,
        to: 'READY',
        status: 'READY',
        actor_role: user.role,
      });
      await enqueueDispatch(tx, orderId);
      return;
    }

    if (target === 'PICKED_UP') {
      await tx`
        UPDATE orders
        SET status = 'PICKED_UP', picked_up_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE id = ${orderId}
      `;
      await recordOrderEvent(tx, orderId, 'status_changed', {
        event: 'status_changed',
        from: order.status,
        to: 'PICKED_UP',
        status: 'PICKED_UP',
        rider_id: order.rider_id,
        actor_role: user.role,
      });
      return;
    }

    if (target === 'DELIVERED') {
      await tx`
        UPDATE orders
        SET status = 'DELIVERED', delivered_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE id = ${orderId}
      `;
      const [assignment] = await tx<{ rider_id: string }[]>`
        UPDATE assignments
        SET status = 'COMPLETED', completed_at = clock_timestamp()
        WHERE order_id = ${orderId} AND status = 'ACTIVE'
        RETURNING rider_id
      `;
      const riderId = assignment?.rider_id ?? order.rider_id;
      if (riderId) {
        await tx`
          UPDATE riders
          SET active_count = GREATEST(active_count - 1, 0)
          WHERE id = ${riderId}
        `;
      }
      await recordOrderEvent(tx, orderId, 'status_changed', {
        event: 'status_changed',
        from: order.status,
        to: 'DELIVERED',
        status: 'DELIVERED',
        rider_id: riderId,
        actor_role: user.role,
      });
      await wakeWaitingOrders(tx, 5);
      return;
    }

    if (target === 'CANCELLED') {
      const pendingOffers = await tx<{ id: string; rider_id: string }[]>`
        SELECT id, rider_id FROM offers
        WHERE order_id = ${orderId} AND status = 'PENDING'
        FOR UPDATE
      `;
      for (const offer of pendingOffers) {
        await tx`
          UPDATE offers
          SET status = 'CANCELLED', responded_at = clock_timestamp()
          WHERE id = ${offer.id}
        `;
        await tx`UPDATE riders SET reserved_count = GREATEST(reserved_count - 1, 0) WHERE id = ${offer.rider_id}`;
      }

      const [assignment] = await tx<{ rider_id: string }[]>`
        UPDATE assignments
        SET status = 'CANCELLED', cancelled_at = clock_timestamp()
        WHERE order_id = ${orderId} AND status = 'ACTIVE'
        RETURNING rider_id
      `;
      if (assignment) {
        await tx`UPDATE riders SET active_count = GREATEST(active_count - 1, 0) WHERE id = ${assignment.rider_id}`;
      }

      await tx`DELETE FROM jobs WHERE order_id = ${orderId}`;

      let nextPaymentStatus = order.payment_status;
      if (order.payment_status === 'PAID') {
        nextPaymentStatus = 'REFUND_PENDING';
        await tx`
          UPDATE payments SET status = 'REFUND_PENDING', updated_at = clock_timestamp()
          WHERE order_id = ${orderId} AND status = 'PAID'
        `;
      }

      await tx`
        UPDATE orders
        SET status = 'CANCELLED', cancelled_at = clock_timestamp(), cancelled_by = ${user.userId},
            cancel_reason = ${reason ?? `cancelled_by_${user.role}`}, rider_id = NULL,
            payment_status = ${nextPaymentStatus}, updated_at = clock_timestamp()
        WHERE id = ${orderId}
      `;
      await recordOrderEvent(tx, orderId, 'status_changed', {
        event: 'status_changed',
        from: order.status,
        to: 'CANCELLED',
        status: 'CANCELLED',
        reason: reason ?? `cancelled_by_${user.role}`,
        payment_status: nextPaymentStatus,
        rider_id: null,
        previous_rider_id: assignment?.rider_id ?? order.rider_id,
        actor_role: user.role,
      });
      return;
    }

    throw new AppError(500, 'UNHANDLED_TRANSITION', `No handler for transition to ${target}`);
  });

  const detail = await getOrderDetail(client, orderId);
  if (!detail) throw notFound('Order');
  return detail;
}
