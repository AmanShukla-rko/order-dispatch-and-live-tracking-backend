import { copyFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'src', 'db', 'migrations');
const target = path.join(root, 'dist', 'db', 'migrations');

await mkdir(target, { recursive: true });
for (const file of await readdir(source)) {
  if (file.endsWith('.sql')) await copyFile(path.join(source, file), path.join(target, file));
}
