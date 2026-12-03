/**
 * How near two households are, for village intros (VIL-916).
 *
 * The match is a distance between coarse centroids: a Canadian forward sortation
 * area or a five-digit US ZIP. It is not the GTA municipality list. A code with
 * no centroid here is skipped by name (`no_point`); nothing guesses a neighbour.
 *
 * The points are public postal geography, checked in. Nothing in this file
 * calls a network. Fifteen kilometres keeps Georgetown with Acton (about 10 km)
 * and leaves Oakville (about 28 km) and east Scarborough (about 19 km) outside,
 * so one city is not one bucket.
 */

export const INTRO_RADIUS_KM = 15;

export interface LatLng {
  lat: number;
  lng: number;
}

const FSA = /^[ABCEGHJ-NPRSTVXY]\d[A-Z]$/;

/** The coarse area in this value: an FSA, a ZIP5, or null when it is neither. */
export function coarseAreaKey(area: string | null | undefined): string | null {
  if (!area) return null;
  const compact = area.replace(/[\s-]/g, '').toUpperCase();
  if (/^\d{5}(?:\d{4})?$/.test(compact)) return compact.slice(0, 5);
  const head = compact.slice(0, 3);
  return FSA.test(head) ? head : null;
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const earthKm = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * earthKm * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function withinIntroRadius(a: LatLng, b: LatLng): boolean {
  return haversineKm(a, b) <= INTRO_RADIUS_KM;
}

/**
 * Coarse centroids for the areas the intro tests and the city-agnostic fixtures
 * name. A production family whose code is absent is not paired from the FSA list.
 */
export const COARSE_CENTROIDS: Readonly<Record<string, LatLng>> = {
  // Toronto neighbourhoods. Riverdale and East York are one walk; east Scarborough is not.
  M4K: { lat: 43.679, lng: -79.352 },
  M4J: { lat: 43.685, lng: -79.338 },
  M5V: { lat: 43.642, lng: -79.387 },
  M1B: { lat: 43.806, lng: -79.194 },
  // Halton Hills (Georgetown, Acton) and Oakville, far enough apart to stay two towns.
  L7G: { lat: 43.651, lng: -79.916 },
  L7J: { lat: 43.633, lng: -80.038 },
  L6H: { lat: 43.467, lng: -79.688 },
  // Thornhill and Markham. Yonge Street is not a reason to refuse a neighbour.
  L3T: { lat: 43.815, lng: -79.424 },
  L4J: { lat: 43.812, lng: -79.45 },
  L3R: { lat: 43.856, lng: -79.337 },
  // Ottawa.
  K1A: { lat: 45.421, lng: -75.697 },
  K1B: { lat: 45.432, lng: -75.6 },
  // Rural Halton (L0P) and Milton.
  L0P: { lat: 43.49, lng: -79.98 },
  L9T: { lat: 43.518, lng: -79.883 },
  // Moncton, Kelowna, Boise — the places a GTA list cannot name.
  E1C: { lat: 46.088, lng: -64.778 },
  E1E: { lat: 46.112, lng: -64.801 },
  V1Y: { lat: 49.888, lng: -119.496 },
  V1W: { lat: 49.863, lng: -119.486 },
  '83702': { lat: 43.616, lng: -116.202 },
  '83706': { lat: 43.596, lng: -116.193 },
};

export function pointForCoarseArea(area: string | null | undefined): LatLng | null {
  const key = coarseAreaKey(area);
  if (key === null) return null;
  return COARSE_CENTROIDS[key] ?? null;
}
