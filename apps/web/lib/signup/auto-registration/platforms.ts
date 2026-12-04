import { type DetectedPlatform, NAMED_PLATFORMS, type NamedPlatform, type Platform } from './types';

/**
 * Which registration platform a live page is. The host and the page's own
 * signals decide it. A town name never does.
 */
const HOSTS: Record<NamedPlatform, readonly string[]> = {
  activenet: ['activecommunities.com', 'activenet.com'],
  perfectmind: ['perfectmind.com'],
  civicrec: ['civicrec.com'],
  recdesk: ['recdesk.com'],
  amilia: ['amilia.com'],
  sportsplus: ['sportsplus.app', 'sportsplus.com', 'sportsplus.co'],
};

const TOKEN: readonly { platform: NamedPlatform; re: RegExp }[] = [
  { platform: 'activenet', re: /active[\s-]*communities|activenet/i },
  { platform: 'perfectmind', re: /perfect[\s-]*mind|bookme4/i },
  { platform: 'civicrec', re: /civicrec/i },
  { platform: 'recdesk', re: /recdesk/i },
  { platform: 'amilia', re: /\bamilia\b/i },
  { platform: 'sportsplus', re: /sports[\s-]*plus/i },
];

function bareHost(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  return host.startsWith('www.') ? host.slice(4) : host;
}

function hostPlatform(hostname: string): NamedPlatform | null {
  const host = bareHost(hostname);
  const found = NAMED_PLATFORMS.filter((platform) =>
    HOSTS[platform].some((root) => host === root || host.endsWith(`.${root}`)),
  );
  if (found.length !== 1) return null;
  return found[0] ?? null;
}

function tokensIn(text: string): NamedPlatform[] {
  return NAMED_PLATFORMS.filter((platform) =>
    TOKEN.some((row) => row.platform === platform && row.re.test(text)),
  );
}

function unique(found: readonly NamedPlatform[]): NamedPlatform[] {
  return [...new Set(found)];
}

function attrHosts(html: string): string[] {
  const hosts: string[] = [];
  for (const match of html.matchAll(/\b(?:src|href|action)\s*=\s*["']([^"']+)["']/gi)) {
    const raw = match[1];
    if (!raw) continue;
    try {
      const url = new URL(raw, 'https://placeholder.invalid');
      if (url.hostname && url.hostname !== 'placeholder.invalid') hosts.push(url.hostname);
    } catch {
      // A broken attribute is not a platform.
    }
  }
  return hosts;
}

function titleAndGenerator(html: string): string {
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '';
  const generator =
    html.match(
      /<meta\b[^>]*name\s*=\s*["']generator["'][^>]*content\s*=\s*["']([^"']*)["']/i,
    )?.[1] ??
    html.match(
      /<meta\b[^>]*content\s*=\s*["']([^"']*)["'][^>]*name\s*=\s*["']generator["']/i,
    )?.[1] ??
    '';
  return `${title}\n${generator}`;
}

function bodyText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, ' ');
}

/**
 * `html === null` means the page was not read: unknown, never a guess from a
 * remembered host. A fetched shell may be empty; a matching host is then enough.
 * One strong page signal wins over a different host. Two strong signals disagree:
 * unknown, and the parent gets the walkthrough.
 */
export function detectPlatform(pageUrl: string, html: string | null): DetectedPlatform {
  if (html === null) return 'unknown';
  let urlPlatform: NamedPlatform | null = null;
  try {
    urlPlatform = hostPlatform(new URL(pageUrl).hostname);
  } catch {
    urlPlatform = null;
  }
  const pageHosts = unique(
    attrHosts(html).flatMap((host) => {
      const platform = hostPlatform(host);
      return platform ? [platform] : [];
    }),
  );
  const strongText = unique(tokensIn(titleAndGenerator(html)));
  const pageStrong = unique([...pageHosts, ...strongText]);
  if (pageStrong.length > 1) return 'unknown';
  if (pageStrong.length === 1) return pageStrong[0] as Platform;
  if (urlPlatform) return urlPlatform;
  if (html.trim().length === 0) return 'unknown';
  const weak = unique(tokensIn(bodyText(html)));
  if (weak.length === 1) return weak[0] as Platform;
  if (weak.length > 1) return 'unknown';
  return 'other';
}

export function isNamedPlatform(value: string): value is NamedPlatform {
  return (NAMED_PLATFORMS as readonly string[]).includes(value);
}
