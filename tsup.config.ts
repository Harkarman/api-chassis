import {defineConfig} from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  target: 'node24',
  platform: 'node',
  dts: true,
  shims: true,
  sourcemap: true,
  clean: true,
});
