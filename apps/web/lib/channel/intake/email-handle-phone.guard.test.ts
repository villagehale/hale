import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * VIL-777 · `phonesOfChat` takes an inbound iMessage `reply` row marked `in_group = false` as
 * proof that its parent wrote in that chat from their own verified phone. That is true of
 * each writer below and of no other, so a new one fails here until it is shown to take
 * `parent_user_id` from the sender's number.
 */
const APP = fileURLToPath(new URL('../../../', import.meta.url));

/** Where an inbound `reply` row is written, and why it may or may not bind a chat. */
const REPLY_WRITERS: Record<string, string> = {
  'lib/channel/inbound-route.ts':
    'handOffToConversation: the owner is resolveVerifiedChannelByPhone(inbound.from)',
  'lib/channel/linq/inbound.ts':
    'recordHandledInbound: its one 1:1 caller maps the sender with mapGroupHandlesToFamily, which is resolveVerifiedChannelByPhone; every other caller is a group or names no chat kind',
  'lib/channel/linq/multi-family.ts': 'a shared group: in_group is never written, so it binds none',
};

/** Where an existing row becomes a `reply`: only one the door held unread, which
 * holdUnreadTurn wrote for resolveVerifiedChannelByPhone(inbound.from). */
const REPLY_PROMOTERS = ['lib/channel/inbound-route.ts', 'lib/channel/intake/opt-out-recovery.ts'];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|fixture)\./.test(entry.name) ? [path] : [];
  });
}

/** Files holding a statement of this kind on channel_messages that matches every pattern. */
function filesWith(statement: RegExp, ...patterns: RegExp[]): string[] {
  return [join(APP, 'lib'), join(APP, 'app')]
    .flatMap(sources)
    .filter((path) =>
      readFileSync(path, 'utf8')
        .split(statement)
        .slice(1)
        .some((rest) => {
          const body = rest.slice(0, rest.search(/\.(returning|onConflict|where)|;\n/));
          return patterns.every((pattern) => pattern.test(body));
        }),
    )
    .map((path) => relative(APP, path))
    .sort();
}

describe('what may bind a chat to a phone', () => {
  it('is written only where the parent is the sender of the text, by their number', () => {
    const inserts = filesWith(
      /\.insert\((?:schema\.)?channelMessages\)/,
      /direction: 'in'/,
      /category: 'reply'/,
    );
    expect(inserts).toEqual(Object.keys(REPLY_WRITERS).sort());
  });

  it('is promoted only from a row the door held unread', () => {
    const updates = filesWith(/\.update\((?:schema\.)?channelMessages\)/, /category: 'reply'/);
    expect(updates).toEqual(REPLY_PROMOTERS);
  });

  it('is not what the writers that name a direction by variable write', () => {
    // An `in` row of these is category intake, or a lane's own category, or off iMessage.
    const open = filesWith(/\.insert\((?:schema\.)?channelMessages\)/, /direction: \w+\.direction/);
    expect(open).toEqual([
      'lib/channel/caregiver/route.ts',
      'lib/channel/intake/machine.ts',
      'lib/channel/intake/provision.ts',
      'lib/channel/join/route.ts',
    ]);
    for (const path of open) {
      const source = readFileSync(join(APP, path), 'utf8');
      expect(source, path).not.toMatch(/category: 'reply'/);
    }
  });
});
