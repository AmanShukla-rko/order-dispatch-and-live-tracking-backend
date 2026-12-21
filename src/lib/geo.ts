const EARTH_RADIUS_METERS = 6_371_000;

export interface Point {
  lat: number;
  lng: number;
}

export function isValidPoint(value: unknown): value is Point {
  if (!value || typeof value !== 'object') return false;
  const point = value as Partial<Point>;
  return (
    typeof point.lat === 'number' &&
    Number.isFinite(point.lat) &&
    point.lat >= -90 &&
    point.lat <= 90 &&
    typeof point.lng === 'number' &&
    Number.isFinite(point.lng) &&
    point.lng >= -180 &&
    point.lng <= 180
  );
}

export function haversineMeters(a: Point, b: Point): number {
  const toRad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function offsetPoint(origin: Point, northMeters: number, eastMeters: number): Point {
  const lat = origin.lat + metersToLat(northMeters);
  const lng = origin.lng + eastMeters / (111_320 * Math.max(0.01, Math.cos((origin.lat * Math.PI) / 180)));
  return { lat: roundCoord(lat), lng: roundCoord(lng) };
}

function metersToLat(meters: number): number {
  return meters / 110_540;
}

export function jitterPoint(origin: Point, maxMeters: number, random: () => number = Math.random): Point {
  const angle = random() * Math.PI * 2;
  const radius = Math.sqrt(random()) * maxMeters;
  return offsetPoint(origin, Math.cos(angle) * radius, Math.sin(angle) * radius);
}

export function roundCoord(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
