import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import nextConfig from '../next.config';
import { managedByVersion } from './patched-packages';

const root = readFileSync(join(process.cwd(), '../../package.json'), 'utf8');
const names = (JSON.parse(root) as { pnpm: { patchedDependencies: Record<string, string> } }).pnpm
  .patchedDependencies;

describe('what the build cache may recognise by version alone', () => {
  const managed = managedByVersion(root);
  const at = (path: string) => managed.test(`/vercel/path0/node_modules/${path}`);

  it('is not a package we patch, so a patch is in the next build', () => {
    expect(Object.keys(names)).toContain('node-fetch@2.7.0');
    for (const dependency of Object.keys(names)) {
      const name = dependency.slice(0, dependency.lastIndexOf('@'));
      expect(at(`${name}/lib/index.mjs`), name).toBe(false);
      expect(managed.test(`/repo/apps/web/node_modules/${name}/index.js`), name).toBe(false);
    }
  });

  it('is every other one, those with a patched name in front included', () => {
    for (const path of [
      'react/index.js',
      '@anthropic-ai/sdk/index.mjs',
      'node-fetch-native/dist/index.mjs',
      'postgres-array/index.js',
      'zod/index.js',
      'next/dist/server/next-server.js',
    ]) {
      expect(at(path), path).toBe(true);
    }
    expect(managed.exec('/vercel/path0/node_modules/react/index.js')?.[1]).toBe(
      '/vercel/path0/node_modules/',
    );
  });

  it.each([
    { isServer: true, nextRuntime: 'nodejs' },
    { isServer: true, nextRuntime: 'edge' },
    { isServer: false },
  ])('is what the build uses, for %o', (side) => {
    const config = { resolve: {}, externals: [], snapshot: { managedPaths: [/./] } };
    nextConfig.webpack?.(config, side as never);
    expect(config.snapshot.managedPaths).toEqual([managed]);
  });

  it('reads a scoped package, and a name with a dot, as that name', () => {
    const scoped = managedByVersion(
      JSON.stringify({ pnpm: { patchedDependencies: { '@scope/a.b@1.0.0': 'patches/x.patch' } } }),
    );
    expect(scoped.test('/x/node_modules/@scope/a.b/index.js')).toBe(false);
    expect(scoped.test('C:\\x\\node_modules\\@scope\\a.b\\index.js')).toBe(false);
    expect(scoped.test('/x/node_modules/@scope/aXb/index.js')).toBe(true);
    expect(scoped.test('/x/node_modules/@scope/other/index.js')).toBe(true);
  });
});
