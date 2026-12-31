/**
 * A read-only look at the live session's page. Structural facts only: the address,
 * the title, and the accessibility tree's roles and names. Field values are not
 * copied (a value can be a card). Nothing here decides paying or paid.
 */
import { signupProviderHost } from '../activenet-host';
import {
  PAGE_WITNESS_DEADLINE_MS,
  type PageWitnessPorts,
  readBrowser,
} from '../browser-use/page-witness';

const MAX_NODES = 60;
const MAX_NAME = 80;
const MAX_ROLE = 40;
const MAX_TITLE = 120;
const MAX_PATH = 200;

export interface PaymentPageNode {
  role: string;
  name: string;
  valuePresent: boolean;
}

export type PaymentPageRead =
  | 'ok'
  | 'no_browser'
  | 'no_cdp'
  | 'attach_failed'
  | 'no_page'
  | 'timeout'
  | 'no_reader';

export interface PaymentPageFacts {
  read: PaymentPageRead;
  host: string | null;
  path: string | null;
  onProviderHost: boolean;
  title: string | null;
  nodes: PaymentPageNode[];
}

export const EMPTY_PAGE: PaymentPageFacts = {
  read: 'no_page',
  host: null,
  path: null,
  onProviderHost: false,
  title: null,
  nodes: [],
};

interface AxNode {
  role?: string;
  name?: string;
  value?: string;
  children?: AxNode[];
}

interface CdpNode {
  nodeId: number;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: string };
  childIds?: number[];
}

interface ReadablePage {
  url(): string;
  title?: () => Promise<string>;
  accessibility?: {
    snapshot(options?: { interestingOnly?: boolean }): Promise<AxNode | null>;
  };
  context?: () => {
    newCDPSession(page: ReadablePage): Promise<{
      send(method: 'Accessibility.getFullAXTree'): Promise<{ nodes: CdpNode[] }>;
      detach(): Promise<void>;
    }>;
  };
}

function clip(value: string | undefined, max: number): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max) : text;
}

export function sameProviderSite(host: string, providerHost: string): boolean {
  const leftHost = signupProviderHost(host);
  const rightHost = signupProviderHost(providerHost);
  if (leftHost.length > 0 && leftHost === rightHost) return true;
  const site = (value: string) => {
    const parts = value.split('.').filter((part) => part.length > 0);
    return parts.length <= 2 ? parts.join('.') : parts.slice(-2).join('.');
  };
  const left = site(leftHost);
  const right = site(rightHost);
  return left.length > 0 && left === right;
}

function addressOf(raw: string): { host: string; path: string } | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return { host: url.hostname, path: clip(url.pathname, MAX_PATH) };
  } catch {
    return null;
  }
}

function axFromCdp(nodes: readonly CdpNode[]): AxNode | null {
  if (nodes.length === 0) return null;
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const childIds = new Set(nodes.flatMap((node) => node.childIds ?? []));
  const root = nodes.find((node) => !childIds.has(node.nodeId)) ?? nodes[0];
  if (!root) return null;
  const build = (node: CdpNode): AxNode => ({
    role: node.role?.value,
    name: node.name?.value,
    value: node.value?.value,
    children: (node.childIds ?? []).flatMap((id) => {
      const next = byId.get(id);
      return next ? [build(next)] : [];
    }),
  });
  return build(root);
}

/** Roles and names, in tree order, capped. A value is reported only as present or not. */
export function nodesFromTree(tree: AxNode | null): PaymentPageNode[] {
  const out: PaymentPageNode[] = [];
  const walk = (node: AxNode) => {
    if (out.length >= MAX_NODES) return;
    const role = clip(node.role, MAX_ROLE);
    const name = clip(node.name, MAX_NAME);
    if (role.length > 0 || name.length > 0) {
      out.push({
        role,
        name,
        valuePresent: typeof node.value === 'string' && node.value.trim().length > 0,
      });
    }
    for (const child of node.children ?? []) walk(child);
  };
  if (tree) walk(tree);
  return out;
}

export function factsFromPage(input: {
  url: string;
  title: string | null;
  tree: AxNode | null;
  providerHost: string;
  read?: PaymentPageRead;
}): PaymentPageFacts {
  const address = addressOf(input.url);
  return {
    read: input.read ?? 'ok',
    host: address?.host ?? null,
    path: address?.path ?? null,
    onProviderHost: address ? sameProviderSite(address.host, input.providerHost) : false,
    title: input.title ? clip(input.title, MAX_TITLE) : null,
    nodes: nodesFromTree(input.tree),
  };
}

async function snapshot(page: ReadablePage): Promise<AxNode | null | 'no_reader'> {
  if (page.accessibility?.snapshot) {
    return page.accessibility.snapshot({ interestingOnly: false });
  }
  if (!page.context) return 'no_reader';
  const session = await page.context().newCDPSession(page);
  try {
    const tree = await session.send('Accessibility.getFullAXTree');
    return axFromCdp(tree.nodes);
  } finally {
    await session.detach().catch(() => undefined);
  }
}

/**
 * Attaches, reads, and disconnects. Disconnecting does not stop the browser.
 * A missing browser, CDP address or reader is named. The tree does not leave this function.
 */
export async function readPaymentPage(
  ports: PageWitnessPorts,
  input: { browserId: string | null; providerHost: string },
): Promise<PaymentPageFacts> {
  if (!input.browserId) return { ...EMPTY_PAGE, read: 'no_browser' };
  const read = readBrowser(ports, input.browserId, async (browser) => {
    try {
      const pages = browser.contexts().flatMap((context) => context.pages());
      const page = pages.find((item) => {
        try {
          return new URL(item.url()).protocol !== 'about:';
        } catch {
          return true;
        }
      }) as ReadablePage | undefined;
      if (!page) return { ...EMPTY_PAGE, read: 'no_page' as const };
      const title = page.title ? await page.title().catch(() => '') : '';
      const tree = await snapshot(page).catch(() => null);
      if (tree === 'no_reader') {
        return factsFromPage({
          url: page.url(),
          title,
          tree: null,
          providerHost: input.providerHost,
          read: 'no_reader',
        });
      }
      return factsFromPage({
        url: page.url(),
        title,
        tree,
        providerHost: input.providerHost,
      });
    } finally {
      await browser.close().catch(() => undefined);
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<PaymentPageFacts>((resolve) => {
    timer = setTimeout(() => resolve({ ...EMPTY_PAGE, read: 'timeout' }), PAGE_WITNESS_DEADLINE_MS);
  });
  const work = read
    .then((item): PaymentPageFacts => {
      if (item === 'no_cdp' || item === 'attach_failed') return { ...EMPTY_PAGE, read: item };
      return item;
    })
    .catch((): PaymentPageFacts => ({ ...EMPTY_PAGE, read: 'attach_failed' }));
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}
