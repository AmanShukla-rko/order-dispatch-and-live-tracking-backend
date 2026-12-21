import type { Role } from '../../lib/auth.js';

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type PaymentStatus = 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';

export function allowedTargets(current: OrderStatus, role: Role): OrderStatus[] {
  const targets: OrderStatus[] = [];

  if (current === 'PLACED' && (role === 'restaurant' || role === 'admin')) targets.push('ACCEPTED');
  if (current === 'ACCEPTED' && (role === 'restaurant' || role === 'admin')) targets.push('READY');
  if (current === 'READY' && (role === 'rider' || role === 'admin')) targets.push('PICKED_UP');
  if (current === 'PICKED_UP' && (role === 'rider' || role === 'admin')) targets.push('DELIVERED');

  if (role === 'customer' && (current === 'PLACED' || current === 'ACCEPTED')) targets.push('CANCELLED');
  if (role === 'restaurant' && ['PLACED', 'ACCEPTED', 'READY'].includes(current)) targets.push('CANCELLED');
  if (role === 'admin' && ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'].includes(current)) targets.push('CANCELLED');

  return targets;
}

export function isTransitionAllowed(current: OrderStatus, target: OrderStatus, role: Role): boolean {
  return allowedTargets(current, role).includes(target);
}
