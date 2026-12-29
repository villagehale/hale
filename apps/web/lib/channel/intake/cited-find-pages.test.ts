import { describe, expect, it } from 'vitest';
import {
  attachCitedFindPages,
  attachFindPages,
  attachUnpricedFindPage,
  citeNamedFindPages,
} from './cited-find-pages';

const PAGE = {
  ref: 'link-abc123',
  url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim/1',
};

describe('attachCitedFindPages', () => {
  it('puts the page after the pick and before the closing question', () => {
    const voiced = `Adapted Ultra Swim is Monday at Main Square. [${PAGE.ref}]\n\nWhat's your daughter's name?`;
    expect(attachCitedFindPages(voiced, [PAGE])).toBe(
      [
        'Adapted Ultra Swim is Monday at Main Square.',
        PAGE.url,
        "What's your daughter's name?",
      ].join('\n\n'),
    );
  });

  it('moves a page that the question bubble cited back in front of the question', () => {
    const voiced = `Ultra Swim is Monday at 5. [${PAGE.ref}] What's her name?`;
    expect(attachCitedFindPages(voiced, [PAGE])).toBe(
      ['Ultra Swim is Monday at 5.', PAGE.url, "What's her name?"].join('\n\n'),
    );
  });

  it('closes a space left in front of a period and drops a punctuation-only bubble', () => {
    const voiced = `Mondays 5:00-5:30 PM . [${PAGE.ref}]\n\n.\n\nWant that one?`;
    expect(attachCitedFindPages(voiced, [PAGE])).toBe(
      ['Mondays 5:00-5:30 PM.', PAGE.url, 'Want that one?'].join('\n\n'),
    );
  });

  it('leaves a reply with no cited page as the sentences the model wrote', () => {
    const voiced = "I can't add them from here. Want me to connect your Gmail and calendar?";
    expect(attachCitedFindPages(voiced, [])).toBe(voiced);
    expect(
      attachCitedFindPages('Ça passe par ta page Famille. Un rappel pour la piscine ?', []),
    ).toBe('Ça passe par ta page Famille. Un rappel pour la piscine ?');
  });

  it('cites the page when the reply names the class and left the ref out', () => {
    const voiced = 'Outdoor Summer Day Camp starts July 5.\n\nWant that one?';
    const cited = citeNamedFindPages(voiced, [{ ...PAGE, title: 'Outdoor Summer Day Camp' }]);
    expect(attachCitedFindPages(cited, [PAGE])).toBe(
      ['Outdoor Summer Day Camp starts July 5.', PAGE.url, 'Want that one?'].join('\n\n'),
    );
  });

  it('attaches only the named venue page when two finds share a class title', () => {
    const stLawrence = {
      ref: 'link-a1b2c3',
      url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/guardian-swim-1/223218?locale=en-US',
      title: 'Guardian Swim 1',
    };
    const mattyEckler = {
      ref: 'link-d4e5f6',
      url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/guardian-swim-1/215113?locale=en-US',
      title: 'Guardian Swim 1',
    };
    const lines = [
      JSON.stringify({
        name: 'Guardian Swim 1',
        venue: 'St. Lawrence Cmty Rec Centre',
        ref: stLawrence.ref,
      }),
      JSON.stringify({
        name: 'Guardian Swim 1',
        venue: 'Matty Eckler Cmty Rec Centre',
        ref: mattyEckler.ref,
      }),
    ];
    const voiced = 'Matty Eckler Guardian Swim 1 is the Sunday class that fits.\n\nWant that one?';
    const sent = attachFindPages(
      voiced,
      [stLawrence, mattyEckler],
      ['Guardian Swim 1', 'Guardian Swim 1'],
      lines,
    );
    expect(sent).toContain(mattyEckler.url);
    expect(sent).not.toContain(stLawrence.url);
    expect(sent).toContain('Matty Eckler Guardian Swim 1 is the Sunday class that fits.');
  });

  it('does not attach another class page when the reply names a different class', () => {
    const vancouver = 'City of Vancouver Community Centre Day Camps';
    const grouse = {
      ref: 'link-abc999',
      url: 'https://www.grousemountain.com/camps',
      title: 'Grouse Mountain Camps',
    };
    const voiced = `${vancouver} run in July. [${grouse.ref}]\n\nWant that one?`;
    const sent = attachFindPages(voiced, [grouse], [vancouver, grouse.title]);
    expect(sent).toContain(vancouver);
    expect(sent).not.toContain(grouse.url);
    expect(sent).not.toMatch(/link-[0-9a-f]{6}/);
  });

  it('adds the named camp page when an unpriced answer asks nothing', () => {
    const page = {
      ref: 'link-abc123',
      url: 'https://www.ubc.ca/camps',
      title: 'UBC Camps',
    };
    expect(
      attachUnpricedFindPage("UBC Camps doesn't have prices posted yet.", [page], [page.title]),
    ).toBe(["UBC Camps doesn't have prices posted yet.", page.url].join('\n\n'));
    expect(
      attachUnpricedFindPage(
        'City of Vancouver Community Centre Day Camps have no price posted yet.',
        [
          {
            ref: 'link-abc999',
            url: 'https://www.grousemountain.com/camps',
            title: 'Grouse Mountain Camps',
          },
        ],
        ['City of Vancouver Community Centre Day Camps', 'Grouse Mountain Camps'],
      ),
    ).toBe('City of Vancouver Community Centre Day Camps have no price posted yet.');
  });

  it('adds only the previously offered camp page when an unpriced reply names no camp', () => {
    const science = {
      ref: 'link-e0b2c8',
      url: 'https://www.scienceworld.ca/summer-camps/',
      title: 'Science World Summer Science Camps',
    };
    const ymca = {
      ref: 'link-5caec7',
      url: 'https://www.ymcabc.ca/child-care/licensed-day-camp',
      title: 'YMCA BC Licensed Day Camps',
    };
    const sent = attachUnpricedFindPage(
      'Neither camp lists a price yet.',
      [ymca, science],
      [ymca.title, science.title],
      ['Science World Summer Science Camps fit Grades 1-8.', science.url],
    );
    expect(sent).toBe(['Neither camp lists a price yet.', science.url].join('\n\n'));
    expect(sent).not.toContain(ymca.url);
  });

  it('adds the one current camp page when an unnamed unpriced reply has no page yet', () => {
    const science = {
      ref: 'link-e0b2c8',
      url: 'https://www.scienceworld.ca/summer-camps/',
      title: 'Science World Summer Science Camps',
    };
    expect(
      attachUnpricedFindPage(
        "Prices aren't listed yet for those 2027 camps.",
        [science],
        [science.title],
      ),
    ).toBe(["Prices aren't listed yet for those 2027 camps.", science.url].join('\n\n'));
  });

  it('keeps only the cited page when an unpriced reply cites one ref', () => {
    const science = {
      ref: 'link-e0b2c8',
      url: 'https://www.scienceworld.ca/summer-camps/',
      title: 'Science World Summer Science Camps',
    };
    const ymca = {
      ref: 'link-5caec7',
      url: 'https://www.ymcabc.ca/child-care/licensed-day-camp',
      title: 'YMCA BC Licensed Day Camps',
    };
    const voiced = "Prices aren't posted yet for those 2027 camps [link-e0b2c8].";
    const placed = attachFindPages(voiced, [ymca, science], [ymca.title, science.title]);
    expect(placed).toContain(science.url);
    expect(placed).not.toContain(ymca.url);
    expect(
      attachUnpricedFindPage(placed, [ymca, science], [ymca.title, science.title], [ymca.url]),
    ).toBe(placed);
    expect(
      attachUnpricedFindPage(voiced, [ymca, science], [ymca.title, science.title], [ymca.url]),
    ).toBe([voiced, science.url].join('\n\n'));
  });

  it('drops a marker that matches no page and leaves the sentences as written', () => {
    expect(
      attachCitedFindPages(
        "Tiny Gym is on in the east end. [link-e7af1b]\n\nWhat's their name?",
        [],
      ),
    ).toBe("Tiny Gym is on in the east end. \n\nWhat's their name?");
  });
});
