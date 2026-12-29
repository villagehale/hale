import { afterEach, describe, expect, it, vi } from 'vitest';
import { locateTorontoPlace, resetTorontoPlaceCache } from './toronto-place';

function polygon(lng: number, lat: number) {
  return {
    type: 'Polygon',
    coordinates: [
      [
        [lng, lat],
        [lng + 0.01, lat],
        [lng + 0.01, lat + 0.01],
        [lng, lat + 0.01],
        [lng, lat],
      ],
    ],
  };
}

describe('locateTorontoPlace', () => {
  afterEach(() => {
    resetTorontoPlaceCache();
    vi.unstubAllGlobals();
  });

  it('places Leslieville and downtown on the official neighbourhoods they stand for', async () => {
    vi.stubGlobal(
      'fetch',
      async (url: string) =>
        ({
          ok: true,
          json: async () => {
            if (String(url).includes('neighbourhoods')) {
              return {
                features: [
                  {
                    properties: { AREA_NAME: 'South Riverdale' },
                    geometry: polygon(-79.34, 43.66),
                  },
                  {
                    properties: { AREA_NAME: 'Yonge-Bay Corridor' },
                    geometry: polygon(-79.38, 43.64),
                  },
                  {
                    properties: { AREA_NAME: 'Downtown Yonge East' },
                    geometry: polygon(-79.37, 43.65),
                  },
                ],
              };
            }
            return { features: [] };
          },
        }) as Response,
    );

    const leslieville = await locateTorontoPlace('Leslieville');
    const downtown = await locateTorontoPlace('downtown Toronto');
    expect(leslieville?.lat).toBeCloseTo(43.665, 2);
    expect(downtown?.lng).toBeCloseTo(-79.375, 2);
    expect(await locateTorontoPlace('Scarborough')).toBeNull();
  });
});
