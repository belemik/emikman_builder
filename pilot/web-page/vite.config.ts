import { lstatSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const root = realpathSync(fileURLToPath(new URL('.', import.meta.url)));
const outDir = fileURLToPath(new URL('./dist-pilot', import.meta.url));
if (lstatSync(outDir, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('PILOT_BUILD_DIRECTORY');

export default defineConfig({
  root,
  publicDir: false,
  base: '/',
  build: { outDir },
});
