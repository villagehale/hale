/**
 * webpack's `snapshot.managedPaths`: what its cache may recognise by version alone. A pnpm
 * patch changes a package and not its version, so a build from a restored cache (every one
 * on Vercel) kept the unpatched file (VIL-784). Every package the root package.json patches
 * is read again instead. The rest is Next's own default.
 */
export function managedByVersion(rootPackageJson: string): RegExp {
  const { pnpm } = JSON.parse(rootPackageJson) as {
    pnpm: { patchedDependencies: Record<string, string> };
  };
  const patched = Object.keys(pnpm.patchedDependencies).map((dependency) =>
    dependency
      .slice(0, dependency.lastIndexOf('@'))
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace('/', '[\\\\/]'),
  );
  return new RegExp(`^(.+?[\\\\/]node_modules[\\\\/])(?!(?:${patched.join('|')})[\\\\/])`);
}
