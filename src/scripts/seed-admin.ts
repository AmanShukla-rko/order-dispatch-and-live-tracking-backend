import { hashPassword } from '../lib/auth.js';
import { closeDb, sql } from '../db/pool.js';

async function main(): Promise<void> {
  const email = (process.env.ADMIN_EMAIL ?? 'admin@tomato.local').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD ?? 'tomato-admin-123';
  const name = process.env.ADMIN_NAME ?? 'Tomato Admin';
  if (password.length < 8) throw new Error('ADMIN_PASSWORD must be at least 8 characters');

  const [user] = await sql<{ id: string }[]>`
    INSERT INTO users (role, name, email, password_hash)
    VALUES ('admin', ${name}, ${email}, ${hashPassword(password)})
    ON CONFLICT (lower(email)) DO UPDATE SET
      role = 'admin', name = EXCLUDED.name, password_hash = EXCLUDED.password_hash,
      token_version = users.token_version + 1
    RETURNING id
  `;
  console.log(`admin ready: ${email} (user ${user.id})`);
}

main()
  .catch((error) => {
    console.error('admin seed failed', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb().catch(() => {});
  });
