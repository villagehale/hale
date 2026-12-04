import type { RegistrationWindow } from '@hale/db';
import { describe, expect, it } from 'vitest';
import { toRegistrationWindowRow } from '~/lib/registration/registration-windows';
import { REGISTRATION_WINDOWS } from '~/lib/registration/registration-windows-data';
import { type RegistrationContextPorts, loadRegistrationWindows } from './registration-context';

/**
 * The coach's view of the radar. Every fact here is one a parent ACTS on — they set an
 * alarm for 7 a.m. on a workday, or they don't because Hale said it had the morning —
 * so the tests are about what may and may not be claimed, not about the shape.
 */

const NOW = new Date('2026-08-21T12:00:00Z');
const TZ = 'America/Toronto';
/** Georgetown. Resolves to Halton Hills alone, which is what buys the head start. */
const GEORGETOWN = 'L7G';

/** The hand-verified seed row, built through the real parser so the test is reading the
 * dataset the sweep reads and not a hand-copied twin of it. */
function haltonHillsFall(): RegistrationWindow {
  const seed = REGISTRATION_WINDOWS.find(
    (w) => w.municipality === 'halton_hills' && w.cycleLabel === 'Fall 2026',
  );
  if (!seed) throw new Error('the Halton Hills Fall 2026 seed is the fixture; it is gone');
  return { id: 'window-1', ...toRegistrationWindowRow(seed) } as RegistrationWindow;
}

function ports(overrides: Partial<RegistrationContextPorts> = {}): RegistrationContextPorts {
  return {
    areaCoarse: async () => GEORGETOWN,
    childAgesMonths: async () => [17],
    windows: async () => [haltonHillsFall()],
    watching: () => true,
    ownCity: async () => [],
    ...overrides,
  };
}

/** The family's own city's opening, as the own-city port hands it over (VIL-684). */
const OWN_CITY = {
  town: 'Greater Sudbury',
  programs: 'Winter 2027 recreation programs',
  opensFor: 'Dec 16, 8:00 a.m.',
  residentsFirst: false,
  generalOpens: null,
  ageApproximate: false,
  watching: true,
};

describe('the coach registration context', () => {
  it('gives the family their OWN date, with the general one named as the later alternative', async () => {
    const [window] = await loadRegistrationWindows(ports(), 'fam-1', 'parent-1', TZ, NOW);

    // Published: taxpayers Tuesday September 1 at 7 a.m.; everyone else seven days later.
    expect(window).toMatchObject({
      town: 'Halton Hills',
      programs: 'Fall 2026 recreation programs',
      opensFor: 'Tue Sep 1 at 7 a.m.',
      residentsFirst: true,
      generalOpens: 'Tue Sep 8 at 7 a.m.',
      ageApproximate: false,
    });
  });

  it('reports watching exactly as the ladder is armed, in both directions', async () => {
    const [armed] = await loadRegistrationWindows(ports(), 'fam-1', 'parent-1', TZ, NOW);
    expect(armed?.watching).toBe(true);

    const [dark] = await loadRegistrationWindows(
      ports({ watching: () => false }),
      'fam-1',
      'parent-1',
      TZ,
      NOW,
    );
    // The date is still theirs to know; the claim that Hale has the morning is not.
    expect(dark?.opensFor).toBe('Tue Sep 1 at 7 a.m.');
    expect(dark?.watching).toBe(false);
  });

  it('claims nothing for a family whose area is outside the covered set', async () => {
    // M9J is Etobicoke — a valid code, not one this window's municipality covers. A
    // neighbouring town's registration morning is worse than silence.
    const outside = await loadRegistrationWindows(
      ports({ areaCoarse: async () => 'M9J' }),
      'fam-1',
      'parent-1',
      TZ,
      NOW,
    );
    expect(outside).toEqual([]);

    const noArea = await loadRegistrationWindows(
      ports({ areaCoarse: async () => null }),
      'fam-1',
      'parent-1',
      TZ,
      NOW,
    );
    expect(noArea).toEqual([]);
  });

  it('drops a window whose doors have already opened for this family', async () => {
    const afterOpen = await loadRegistrationWindows(
      ports(),
      'fam-1',
      'parent-1',
      TZ,
      new Date('2026-09-02T12:00:00Z'),
    );
    expect(afterOpen).toEqual([]);
  });

  it("falls to the family's own city when no hand-verified window is theirs", async () => {
    const asked: string[] = [];
    const ownCity = async (familyId: string, parentUserId: string) => {
      asked.push(`${familyId}/${parentUserId}`);
      return [OWN_CITY];
    };

    const outside = await loadRegistrationWindows(
      ports({ areaCoarse: async () => 'P3A', ownCity }),
      'fam-1',
      'parent-1',
      TZ,
      NOW,
    );
    expect(outside).toEqual([OWN_CITY]);
    // A stored city with no postal area still reaches its own city's page.
    const noArea = await loadRegistrationWindows(
      ports({ areaCoarse: async () => null, ownCity }),
      'fam-2',
      'parent-1',
      TZ,
      NOW,
    );
    expect(noArea).toEqual([OWN_CITY]);
    expect(asked).toEqual(['fam-1/parent-1', 'fam-2/parent-1']);
  });

  it('names the Toronto district on the window the postal code resolves to', async () => {
    const eastYork = REGISTRATION_WINDOWS.find(
      (window) => window.municipality === 'toronto' && window.district === 'toronto_east_york',
    );
    const northYork = REGISTRATION_WINDOWS.find(
      (window) => window.municipality === 'toronto' && window.district === 'north_york',
    );
    if (!eastYork || !northYork) throw new Error('Toronto fall mornings are the fixture');
    const windows = [eastYork, northYork].map(
      (seed, index) =>
        ({ id: `toronto-${index}`, ...toRegistrationWindowRow(seed) }) as RegistrationWindow,
    );
    const before = new Date('2026-08-21T12:00:00Z');

    const [christie] = await loadRegistrationWindows(
      ports({
        areaCoarse: async () => 'M6G',
        windows: async () => windows,
      }),
      'fam-m6g',
      'parent-1',
      TZ,
      before,
    );
    expect(christie).toMatchObject({
      town: 'Toronto and East York',
      opensFor: 'Tue Sep 15 at 7 a.m.',
    });
    expect(christie?.opensFor).not.toContain('Sep 16');

    const [willowdale] = await loadRegistrationWindows(
      ports({
        areaCoarse: async () => 'M2N',
        windows: async () => windows,
      }),
      'fam-m2n',
      'parent-1',
      TZ,
      before,
    );
    expect(willowdale).toMatchObject({ town: 'North York', opensFor: 'Wed Sep 16 at 7 a.m.' });

    const split = await loadRegistrationWindows(
      ports({
        areaCoarse: async () => 'M4N',
        windows: async () => windows,
      }),
      'fam-m4n',
      'parent-1',
      TZ,
      before,
    );
    expect(split).toEqual([]);
  });

  it('never asks the own city for a family the hand radar already covers', async () => {
    let asked = false;
    const windows = await loadRegistrationWindows(
      ports({
        ownCity: async () => {
          asked = true;
          return [OWN_CITY];
        },
      }),
      'fam-1',
      'parent-1',
      TZ,
      NOW,
    );
    expect(windows.map((window) => window.town)).toEqual(['Halton Hills']);
    expect(asked).toBe(false);
  });

  it('never speaks an opening that is the minute the row was verified', async () => {
    const catalog = haltonHillsFall();
    const stamp = new Date('2026-09-01T22:09:00.000Z');
    const copied = {
      ...catalog,
      openAt: stamp,
      verifiedAt: stamp,
      residentOpenAt: null,
      notes: null,
    };
    const windows = await loadRegistrationWindows(
      ports({ windows: async () => [copied] }),
      'fam-1',
      'parent-1',
      TZ,
      NOW,
    );
    expect(windows).toEqual([]);
    expect(JSON.stringify(windows)).not.toContain('6:09');
  });

  it('never speaks a live-page row clock, even when this family is watching that window', async () => {
    const catalog = haltonHillsFall();
    const livePage = {
      ...catalog,
      id: 'live-page',
      cycleLabel: 'Winter 2027',
      openAt: new Date('2026-12-10T23:43:00.000Z'),
      residentOpenAt: null,
      residentPriorityDays: null,
      notes: 'Read from the live page.',
    };
    const withBoth = ports({
      windows: async () => [catalog, livePage],
      familyWatchWindowIds: async () => new Set<string>(),
    });

    const hidden = await loadRegistrationWindows(withBoth, 'fam-1', 'parent-1', TZ, NOW);
    expect(hidden.map((window) => window.opensFor)).toEqual(['Tue Sep 1 at 7 a.m.']);
    expect(JSON.stringify(hidden)).not.toContain('6:43');

    const shown = await loadRegistrationWindows(
      ports({
        windows: async () => [catalog, livePage],
        familyWatchWindowIds: async () => new Set(['live-page']),
      }),
      'fam-1',
      'parent-1',
      TZ,
      NOW,
    );
    expect(shown.map((window) => window.opensFor)).toEqual(['Tue Sep 1 at 7 a.m.']);
    expect(JSON.stringify(shown)).not.toContain('6:43');

    let askedOwnCity = false;
    const onlyCache = await loadRegistrationWindows(
      ports({
        windows: async () => [livePage],
        familyWatchWindowIds: async () => new Set<string>(),
        ownCity: async () => {
          askedOwnCity = true;
          return [OWN_CITY];
        },
      }),
      'fam-1',
      'parent-1',
      TZ,
      NOW,
    );
    expect(onlyCache).toEqual([OWN_CITY]);
    expect(askedOwnCity).toBe(true);
    expect(JSON.stringify(onlyCache)).not.toContain('6:43');
  });
});
