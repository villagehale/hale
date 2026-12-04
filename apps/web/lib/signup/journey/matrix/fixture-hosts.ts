import dns from 'node:dns';

/**
 * Names that resolve to this machine for a fixture redirect. A custom domain
 * stays on loopback, so a walk never opens a real registration host.
 * The set lives on globalThis because the test runner can load this file twice.
 */
const HOSTS = Symbol.for('hale.journey.fixtureHosts');
const INSTALLED = Symbol.for('hale.journey.fixtureHostsInstalled');

type HostState = typeof globalThis & {
  [HOSTS]?: Set<string>;
  [INSTALLED]?: boolean;
};

function bucket(): Set<string> {
  const state = globalThis as HostState;
  state[HOSTS] ??= new Set();
  return state[HOSTS];
}

export function allowLoopbackHost(hostname: string): void {
  bucket().add(hostname);
  install();
}

export function isFixtureHost(hostname: string): boolean {
  return bucket().has(hostname);
}

function install(): void {
  const state = globalThis as HostState;
  if (state[INSTALLED]) return;
  state[INSTALLED] = true;
  const original = dns.lookup;
  const patched = ((hostname: string, options: unknown, callback?: unknown) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts =
      typeof options === 'object' && options !== null ? (options as { all?: boolean }) : undefined;
    if (bucket().has(hostname) && typeof cb === 'function') {
      if (opts?.all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
      else cb(null, '127.0.0.1', 4);
      return undefined;
    }
    return (original as (...args: unknown[]) => unknown).call(dns, hostname, options, callback);
  }) as typeof dns.lookup;
  dns.lookup = patched;
}
