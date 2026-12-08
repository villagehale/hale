/**
 * Request-time plan_v2 read. The item is fetched from Global Config (Edge
 * Config) with `cache: 'no-store'`. A thrown error is not logged: the message
 * and the URL can carry the connection token.
 */

import {
  type EnvBag,
  PLAN_V2_EDGE_KEY,
  PLAN_V2_FETCH_CACHE,
  type PlanV2EdgeState,
  type PlanV2Read,
  type PlanV2Ready,
  classifyPlanV2Edge,
  closePlanV2UnlessReady,
  planV2ConnectionString,
  planV2EnvInexact,
  planV2Missing,
  planV2Readiness,
  resolvePlanV2,
} from './plan-v2.js';

export {
  PLAN_V2_CONNECTION_ENVS,
  PLAN_V2_EDGE_KEY,
  PLAN_V2_FETCH_CACHE,
  PLAN_V2_PRICE_ENV_NAMES,
  PLAN_V2_SURFACES,
  classifyPlanV2Edge,
  closePlanV2UnlessReady,
  isPlanV2Marker,
  planV2ConnectionString,
  planV2Missing,
  planV2Readiness,
  planV2Surface,
  resolvePlanV2,
  type PlanV2Edge,
  type PlanV2EdgeState,
  type PlanV2Marker,
  type PlanV2PriceEnvName,
  type PlanV2Read,
  type PlanV2Ready,
  type PlanV2Source,
  type PlanV2Surface,
} from './plan-v2.js';

export type PlanV2EdgeReader = () => Promise<unknown>;

const noted = new Set<string>();
let injected: PlanV2EdgeReader | null = null;

const STORE_HOSTS = new Set(['global-config.vercel.com', 'edge-config.vercel.com']);
const STORE_ID = /^ecfg_[A-Za-z0-9]+$/;

interface StoreConnection {
  baseUrl: string;
  token: string;
  version: string;
}

export function setPlanV2EdgeReaderForTests(reader: PlanV2EdgeReader | null): void {
  injected = reader;
}

export function resetPlanV2ForTests(): void {
  injected = null;
  noted.clear();
}

function note(code: string): void {
  if (noted.has(code)) return;
  noted.add(code);
  console.warn(`plan-v2 ${code}`);
}

/** The connection string Vercel copies into GLOBAL_CONFIG or EDGE_CONFIG. */
function parseStoreConnection(text: string): StoreConnection | null {
  if (text.startsWith('edge-config:')) {
    const params = new URLSearchParams(text.slice('edge-config:'.length));
    const id = params.get('id');
    const token = params.get('token');
    if (!storeId(id) || !storeToken(token)) return null;
    return { baseUrl: `https://edge-config.vercel.com/${id}`, token, version: '1' };
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !STORE_HOSTS.has(url.host)) return null;
  const id = url.pathname.slice(1);
  const token = url.searchParams.get('token');
  if (!storeId(id) || !storeToken(token)) return null;
  return { baseUrl: `https://${url.host}/${id}`, token, version: '1' };
}

function storeId(id: string | null): id is string {
  return id !== null && STORE_ID.test(id);
}

/** A token with whitespace can break the header. It is never logged. */
function storeToken(token: string | null): token is string {
  return token !== null && token.length > 0 && !/[\s]/.test(token);
}

async function fetchItem(connection: StoreConnection): Promise<unknown> {
  const url = `${connection.baseUrl}/item/${encodeURIComponent(PLAN_V2_EDGE_KEY)}?version=${connection.version}`;
  // @types/node's RequestInit omits `cache`. Node and Next both honor it.
  // Without it, Next's data cache can keep the item until the next deploy.
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${connection.token}` },
    cache: PLAN_V2_FETCH_CACHE,
    redirect: 'error',
  } as RequestInit);
  if (response.ok) return response.json();
  await response.arrayBuffer().catch(() => undefined);
  if (response.status === 404 && response.headers.has('x-edge-config-digest')) return undefined;
  throw new Error('plan-v2 edge item was not read');
}

async function readEdge(env: EnvBag): Promise<PlanV2EdgeState> {
  if (injected) {
    try {
      return classifyPlanV2Edge(await injected());
    } catch {
      return { status: 'unreadable' };
    }
  }
  const raw = planV2ConnectionString(env);
  if (!raw) return { status: 'absent' };
  const connection = parseStoreConnection(raw);
  if (!connection) return { status: 'unreadable' };
  try {
    return classifyPlanV2Edge(await fetchItem(connection));
  } catch {
    return { status: 'unreadable' };
  }
}

function noteEdge(edge: PlanV2EdgeState): void {
  if (edge.status === 'read') return;
  if (edge.status === 'not-boolean') {
    note(`edge not-boolean ${edge.valueType}`);
    return;
  }
  note(`edge ${edge.status}`);
}

/** One read. Absence of the store is named on the result and logged once. */
export async function readPlanV2(env: EnvBag = process.env): Promise<PlanV2Read> {
  const edge = await readEdge(env);
  noteEdge(edge);
  if (planV2EnvInexact(env)) note('env inexact');
  const read = closePlanV2UnlessReady(resolvePlanV2(env, edge), env);
  if (read.source === 'refused' && read.missing && read.missing.length > 0) {
    note(`refused ${read.missing.join(' ')}`);
  }
  return read;
}

/**
 * Boot report. The same log line as a refused read, once per process, so boot
 * and the first refuse do not double-log. Names only.
 */
export function reportPlanV2ReadinessAtBoot(env: EnvBag = process.env): PlanV2Ready {
  const ready = planV2Readiness(env);
  if (!ready.ready) note(`refused ${planV2Missing(env).join(' ')}`);
  return ready;
}

export async function planV2Enabled(env: EnvBag = process.env): Promise<boolean> {
  return (await readPlanV2(env)).enabled;
}
