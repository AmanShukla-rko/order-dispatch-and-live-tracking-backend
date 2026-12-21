import type { Queryable } from '../../db/pool.js';

export const DEFAULT_MENU = [
  { name: 'Paneer Butter Masala', description: 'Tomato gravy, soft paneer, served with two rotis', priceMinor: 26_000, category: 'Mains' },
  { name: 'Chicken Biryani', description: 'Dum-cooked basmati rice with chicken and raita', priceMinor: 29_000, category: 'Mains' },
  { name: 'Masala Dosa', description: 'Crisp dosa with potato masala and chutney', priceMinor: 14_000, category: 'Breakfast' },
  { name: 'Veg Burger', description: 'Grilled patty, lettuce and house sauce', priceMinor: 12_000, category: 'Snacks' },
  { name: 'Cold Coffee', description: 'Chilled coffee with milk', priceMinor: 9_000, category: 'Beverages' },
] as const;

export async function seedDefaultMenu(client: Queryable, restaurantId: string): Promise<void> {
  for (const item of DEFAULT_MENU) {
    await client`
      INSERT INTO menu_items (restaurant_id, name, description, price_minor, category)
      VALUES (${restaurantId}, ${item.name}, ${item.description}, ${item.priceMinor}, ${item.category})
    `;
  }
}
