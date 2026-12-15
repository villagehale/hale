import { describe, expect, it } from 'vitest';
import { findActivitiesTool } from '~/lib/channel/activity/tools';
import { watchForOpeningTool } from '~/lib/channel/spots/tool';
import { searchVillageTool } from '~/lib/coach/tools';
import { loadCronSkill } from '~/lib/cron/skill';
import { plainText, toSmsReply } from './reply';
import { skillForRegisteredTools } from './skill-tools';
import { buildChannelCoachTools } from './tools';

/**
 * The live-path parity gate: `toAnthropicTools` only offers the model the tools NAMED
 * in the skill frontmatter, so a registered-but-unlisted tool is a silent no-op — the
 * model can never call it, and the failure looks like the model choosing not to. Over
 * SMS that reads as Hale refusing to move an event it can plainly see.
 *
 * The reverse direction matters too: a skill that lists a tool nobody registered makes
 * `runAgent` THROW mid-turn, which the router answers with the honesty template. Both
 * directions are asserted against the real skill file.
 */
describe('coach-channel-sms tools ↔ skill allowlist (live path)', () => {
  const registered = () =>
    buildChannelCoachTools({
      familyId: 'f',
      familyCountry: 'CA',
      reader: {} as never,
      draftPort: {} as never,
      villageTool: searchVillageTool({} as never),
      // Production always wires the web lane and all three collectors (see
      // productionChannelCoach), and every conditional verb — the offer, the referral,
      // the web search, the promise — is only registered when its dependency is present.
      // So parity has to be checked against the set the LIVE path actually builds, not
      // against the smallest one this function can produce.
      activity: { reader: {} as never, finder: {} as never },
      // Production wires the watch verb's three ports too (see productionChannelCoach),
      // and the frontmatter names it — a parity set built without them would report a
      // skill listing a tool nobody registers, which is a mid-turn throw in prod.
      spots: {
        fetchBody: {} as never,
        reader: {} as never,
        watchConsentGranted: {} as never,
        readClassAvailability: {} as never,
        parentWords: '',
        linksThisTurn: () => [],
      },
      onOffer: () => {},
      onShare: () => {},
      onPromise: () => {},
      onWatch: () => {},
      now: new Date(),
    }).map((t) => t.name);

  it('offers the model every tool the runtime registers', async () => {
    const skill = await loadCronSkill('coach-channel-sms');
    const allowlist = new Set(skill.meta.tools);

    expect(registered().filter((name) => !allowlist.has(name))).toEqual([]);
  });

  it('lists no tool the runtime does not register', async () => {
    const skill = await loadCronSkill('coach-channel-sms');
    const built = new Set(registered());

    expect(skill.meta.tools.filter((name) => !built.has(name))).toEqual([]);
  });

  it('a run that registers no tools lists none, including lookup_week', async () => {
    const skill = await loadCronSkill('coach-channel-sms');
    expect(skill.meta.tools).toContain('lookup_week');
    expect(skillForRegisteredTools(skill, []).meta.tools).toEqual([]);
    expect(skillForRegisteredTools(skill, [{ name: 'search_village' }]).meta.tools).toEqual([
      'search_village',
    ]);
  });

  it('routes the channel turn through the converse tier, like the app’s Ask', async () => {
    const skill = await loadCronSkill('coach-channel-sms');

    expect(skill.meta.task).toBe('converse');
  });

  /**
   * VIL-434. The skill asks for a brief reply in tone, never a sentence or
   * character count, and `toSmsReply` enforces no length: a long body goes out
   * whole, including through "St.".
   */
  it('does not cut a long reply, and the skill sets tone rather than a count', async () => {
    const skill = await loadCronSkill('coach-channel-sms');
    const long = plainText(
      "Nothing's on the calendar today. The Kids & Me drop-in at St. Lawrence Community Centre runs this afternoon and the rest of this note is here so two segments cannot hold it. ".repeat(
        4,
      ),
    );

    expect(skill.instructions).toContain('Text like a friend: chill, casual, and brief.');
    expect(skill.instructions).not.toMatch(
      /\b(one|two|three) (short )?sentences?\b(?! (in this file|is true))/i,
    );
    expect(skill.instructions).not.toContain('gets cut off');
    expect(toSmsReply(long, { children: [], now: new Date('2026-10-12T14:07:00.000Z') })).toBe(
      long,
    );
    expect(long.length).toBeGreaterThan(306);
  });

  /**
   * VIL-365 · a bare activity ask searches the village and does not open on the
   * week. A day or a kind of place also reads the family's own week, and that
   * day comes first, and then what checked out. A bare ask does not open on the
   * week. A full class with no link is asked for as a question. Coaching is one
   * sentence under 200 characters, and the skill never narrates what it has
   * verified. A draft is confirmed in ordinary words, never by telling them to
   * reply YES.
   */
  it('tells the coach to search before asking when a parent wants activities', async () => {
    const skill = await loadCronSkill('coach-channel-sms');
    const find = findActivitiesTool({
      reader: {} as never,
      finder: {} as never,
      onPromise: () => {},
    });

    expect(skill.instructions).toContain('Search in this turn, before any question');
    expect(skill.instructions).toContain('not an unresolved target');
    expect(skill.instructions).toContain('Anything going on Saturday');
    expect(skill.instructions).toContain("who's around this weekend");
    expect(skill.instructions).toContain('The live web only when');
    expect(skill.instructions).toContain('Their own day comes first');
    expect(skill.instructions).toContain('it does not open on the week');
    // coach-find-day owns the day of a bare find; the base skill does not say it has none.
    expect(skill.instructions).not.toContain('No day and no kind of place');
    expect(skill.instructions).toContain('Then what checked out');
    // A missing course-page link is asked with a question mark, and a statement
    // that you need the link is not an ask. The skill and the watch-tool prompt
    // each keep that rule in the wording they have now.
    const skillProse = skill.instructions.replace(/\s+/g, ' ');
    const missingLinkAsk =
      'The ask is a question, and the message contains a question mark. A statement that you need the link is not an ask: they have nothing to answer.';
    expect(skillProse).toContain(missingLinkAsk);
    expect(skillProse).toContain("Send me the link from that class's page?");
    const watch = watchForOpeningTool({
      fetchBody: {} as never,
      reader: {} as never,
      readClassAvailability: {} as never,
      watchConsentGranted: {} as never,
      parentWords: '',
      linksThisTurn: () => [],
      onWatch: () => {},
    });
    expect(watch.description).toContain(
      'ask for the link from the course page as a question with a question mark. A statement that you need the link is not an ask.',
    );
    expect(skill.instructions).not.toContain('One checked find');
    expect(skill.instructions).not.toContain('Do not add a second outing');
    expect(skill.instructions).toContain('exactly one thing that fits');
    expect(skill.instructions).toContain('Do not tell them to reply with a keyword');
    expect(skill.instructions).not.toContain('YES to confirm');
    expect(skill.instructions).not.toContain('Reply YES');
    expect(skill.instructions).not.toContain('Under 200 characters');
    expect(skill.instructions).not.toContain("what I've got verified");
    expect(skill.instructions).toContain('not them asking that nearby question again');
    expect(skill.instructions).toContain('Do not search instead of asking');
    expect(skill.instructions).toContain('Do not add a question offering to look again');
    expect(find.description).toContain('do not stop to ask which child');
    expect(find.description).toContain('do not call this beside a checked find');
    expect(find.description).toContain('their own week comes first');
    expect(find.description).not.toContain('even when the radar already has a find');
  });

  /** VIL-589. The runtime fills `helpLines` for where the family is; 811 is a dig line in the US. */
  it('gives the help lines from the context key the runtime fills, never a number of its own', async () => {
    const skill = await loadCronSkill('coach-channel-sms');
    const prose = skill.instructions.replace(/\s+/g, ' ');
    expect(prose).toContain('give BOTH lines in `helpLines`');
    expect(prose).toContain('Never a number it does not carry');
    expect(prose).not.toContain('Call 811');
    expect(prose).not.toContain('811 any time');
  });

  it('tells the coach the reply is the class plus the marker, without a phrase ban list (VIL-501)', async () => {
    const skill = await loadCronSkill('coach-channel-sms');
    const prose = skill.instructions.replace(/\s+/g, ' ');
    expect(prose).toContain('The parent never hears how the page is attached');
    expect(prose).toContain('write the class');
    expect(prose).toContain('[link-1a2b3c]');
    expect(prose).toContain('do not invent an address');
    expect(prose).not.toContain('Never say a ref came back');
    expect(prose).not.toContain('No ref, no page');
  });

  it('tells a nearby find to search again when the parent names another town (VIL-523)', async () => {
    const skill = await loadCronSkill('coach-nearby-find');
    const prose = skill.instructions.replace(/\s+/g, ' ');
    expect(prose).toContain('changes the area');
    expect(prose).toContain('searches again');
    expect(prose).toContain('`area`');
    expect(prose).not.toContain("don't promise a fresh search");
    expect(prose).not.toContain('finding still looks');
  });

  it('loads the shorten skill as a tool-less rewrite, not a canned reply', async () => {
    const skill = await loadCronSkill('coach-channel-shorten');

    expect(skill.meta.task).toBe('converse');
    expect(skill.meta.tools).toEqual([]);
    expect(skill.instructions).toContain('ceiling');
    expect(skill.instructions).toContain('Do not cut a sentence in half');
  });
});
