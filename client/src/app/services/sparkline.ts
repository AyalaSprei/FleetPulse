/**
 * Pure SVG geometry for the vehicle-detail charts. No Angular, no DOM — the
 * components only bind the strings produced here.
 *
 * Hand-rolled instead of pulled from a charting library: the surface is three
 * sparklines and three dials, and keeping it as pure functions means the
 * scaling, the gap handling and the "this value was held, not measured"
 * styling are unit-testable rather than hidden inside a library's canvas.
 */

const EPSILON = 1e-9;

/** Path coordinates are rounded — full float precision only bloats the DOM. */
function round(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export interface Scale {
  min: number;
  max: number;
}

export interface SeriesPoint {
  /** Epoch ms. */
  t: number;
  /** `null` = nothing trusted at this time; the line breaks rather than guessing. */
  value: number | null;
  /**
   * The value is real but was not measured at this instant — either held through
   * a sensor fault or backfilled from the synthetic history endpoint. Drawn
   * dashed so a dispatcher can tell a measurement from a carried-forward value.
   */
  provisional?: boolean;
}

export interface SeriesOptions {
  width: number;
  height: number;
  scale: Scale;
  /** Vertical inset so a stroke at the extremes is not clipped. */
  padding?: number;
  /** Time window to map onto the width. Defaults to first/last point. */
  domain?: { from: number; to: number };
}

export interface SeriesGeometry {
  /** Runs between two measured points. */
  solid: string[];
  /** Runs where at least one endpoint was held or backfilled. */
  provisional: string[];
  /** One closed subpath per contiguous run, so gaps are not bridged by fill. */
  area: string[];
  last: { x: number; y: number; value: number } | null;
  domain: { from: number; to: number };
  scale: Scale;
}

export interface AutoScaleOptions {
  /** Values the axis must cover even if the data never reaches them. */
  include?: readonly number[];
  /** Axis never narrower than this, so a flat line is not magnified into noise. */
  minSpan?: number;
  /** Headroom above and below, as a fraction of the span. */
  padFraction?: number;
  hardMin?: number;
  hardMax?: number;
}

export function fixedScale(min: number, max: number): Scale {
  return max - min < EPSILON ? { min, max: min + 1 } : { min, max };
}

/**
 * Derives an axis from the data, widened to include any required values and to
 * a sensible minimum span.
 *
 * A flat series would otherwise produce a zero-height range and divide by zero;
 * it also *reads* wrong — magnifying sensor jitter into a dramatic waveform.
 */
export function autoScale(
  values: readonly (number | null | undefined)[],
  options: AutoScaleOptions = {},
): Scale {
  const { include = [], minSpan = 1, padFraction = 0, hardMin, hardMax } = options;

  const finite = [...values, ...include].filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value),
  );

  if (finite.length === 0) {
    const min = hardMin ?? 0;
    return { min, max: min + minSpan };
  }

  let min = Math.min(...finite);
  let max = Math.max(...finite);

  const pad = (max - min) * padFraction;
  min -= pad;
  max += pad;

  const deficit = minSpan - (max - min);
  if (deficit > 0) {
    min -= deficit / 2;
    max += deficit / 2;
  }

  if (hardMin !== undefined) min = Math.max(min, hardMin);
  if (hardMax !== undefined) max = Math.min(max, hardMax);

  return fixedScale(min, max);
}

interface PlacedPoint {
  x: number;
  y: number;
  value: number;
  provisional: boolean;
}

function defaultDomain(points: readonly SeriesPoint[]): { from: number; to: number } {
  if (points.length === 0) return { from: 0, to: 1 };
  const from = points[0].t;
  const to = points[points.length - 1].t;
  return to > from ? { from, to } : { from, to: from + 1 };
}

function lineOf(run: readonly PlacedPoint[]): string {
  if (run.length === 0) return '';
  // A single point still has to be visible; a zero-length line with a round cap
  // renders as a dot.
  if (run.length === 1) {
    return `M ${round(run[0].x)},${round(run[0].y)} L ${round(run[0].x)},${round(run[0].y)}`;
  }
  return run
    .map((point, index) => `${index === 0 ? 'M' : 'L'} ${round(point.x)},${round(point.y)}`)
    .join(' ');
}

function areaOf(run: readonly PlacedPoint[], baseline: number): string {
  if (run.length < 2) return '';
  const first = run[0];
  const last = run[run.length - 1];
  return `${lineOf(run)} L ${round(last.x)},${round(baseline)} L ${round(first.x)},${round(baseline)} Z`;
}

/**
 * Splits a contiguous run into solid and dashed sub-runs.
 *
 * A *segment* is provisional when either of its endpoints is, and the boundary
 * point belongs to both sub-runs — otherwise the line would show a one-pixel
 * gap everywhere a sensor fault starts or ends.
 */
function splitByStyle(run: readonly PlacedPoint[]): { d: string; provisional: boolean }[] {
  if (run.length === 0) return [];
  if (run.length === 1) return [{ d: lineOf(run), provisional: run[0].provisional }];

  const output: { d: string; provisional: boolean }[] = [];
  let current: PlacedPoint[] = [run[0]];
  let flag = run[0].provisional || run[1].provisional;

  for (let i = 1; i < run.length; i++) {
    const segmentFlag = run[i - 1].provisional || run[i].provisional;

    if (segmentFlag !== flag) {
      output.push({ d: lineOf(current), provisional: flag });
      current = [run[i - 1]];
      flag = segmentFlag;
    }
    current.push(run[i]);
  }

  output.push({ d: lineOf(current), provisional: flag });
  return output;
}

export function buildSeries(
  points: readonly SeriesPoint[],
  options: SeriesOptions,
): SeriesGeometry {
  const { width, height, scale } = options;
  const padding = options.padding ?? 2;

  const usable = points.filter((point) => Number.isFinite(point.t));
  const domain = options.domain ?? defaultDomain(usable);

  const timeSpan = Math.max(EPSILON, domain.to - domain.from);
  const valueSpan = Math.max(EPSILON, scale.max - scale.min);
  const top = padding;
  const bottom = height - padding;

  const toX = (t: number): number => clamp(((t - domain.from) / timeSpan) * width, 0, width);
  const toY = (value: number): number =>
    bottom - ((clamp(value, scale.min, scale.max) - scale.min) / valueSpan) * (bottom - top);

  const solid: string[] = [];
  const provisional: string[] = [];
  const area: string[] = [];
  let last: SeriesGeometry['last'] = null;

  let run: PlacedPoint[] = [];

  const flush = (): void => {
    if (run.length === 0) return;

    for (const part of splitByStyle(run)) {
      if (!part.d) continue;
      (part.provisional ? provisional : solid).push(part.d);
    }

    const filled = areaOf(run, bottom);
    if (filled) area.push(filled);

    run = [];
  };

  for (const point of usable) {
    if (point.value === null || !Number.isFinite(point.value)) {
      flush();
      continue;
    }

    const placed: PlacedPoint = {
      x: toX(point.t),
      y: toY(point.value),
      value: point.value,
      provisional: point.provisional === true,
    };

    run.push(placed);
    last = { x: placed.x, y: placed.y, value: placed.value };
  }

  flush();

  return { solid, provisional, area, last, domain, scale };
}

/* ---------- radial gauge ---------- */

/** Dial runs from bottom-left, over the top, to bottom-right: a 270° sweep. */
export const GAUGE_START_DEG = 225;
export const GAUGE_SWEEP_DEG = 270;

/** 0° is 12 o'clock and degrees increase clockwise. */
export function polarPoint(
  cx: number,
  cy: number,
  radius: number,
  degrees: number,
): { x: number; y: number } {
  const radians = ((degrees - 90) * Math.PI) / 180;
  return { x: cx + radius * Math.cos(radians), y: cy + radius * Math.sin(radians) };
}

export function arcPath(
  cx: number,
  cy: number,
  radius: number,
  fromDeg: number,
  toDeg: number,
): string {
  const sweep = toDeg - fromDeg;
  if (Math.abs(sweep) < EPSILON) return '';

  const start = polarPoint(cx, cy, radius, fromDeg);
  const end = polarPoint(cx, cy, radius, toDeg);
  const largeArc = Math.abs(sweep) > 180 ? 1 : 0;
  const clockwise = sweep > 0 ? 1 : 0;

  return `M ${round(start.x)},${round(start.y)} A ${round(radius)},${round(radius)} 0 ${largeArc} ${clockwise} ${round(end.x)},${round(end.y)}`;
}

/** Where the value sits on the dial, 0..1. `null` reads as empty, not as zero. */
export function gaugeFraction(value: number | null, scale: Scale): number {
  if (value === null || !Number.isFinite(value)) return 0;
  const span = scale.max - scale.min;
  if (span < EPSILON) return 0;
  return clamp((value - scale.min) / span, 0, 1);
}

/** Full dial track, for the background arc. */
export function gaugeTrack(cx: number, cy: number, radius: number): string {
  return arcPath(cx, cy, radius, GAUGE_START_DEG, GAUGE_START_DEG + GAUGE_SWEEP_DEG);
}

/** Filled portion of the dial up to `value`. */
export function gaugeValueArc(
  cx: number,
  cy: number,
  radius: number,
  value: number | null,
  scale: Scale,
): string {
  const fraction = gaugeFraction(value, scale);
  if (fraction <= 0) return '';
  return arcPath(
    cx,
    cy,
    radius,
    GAUGE_START_DEG,
    GAUGE_START_DEG + GAUGE_SWEEP_DEG * fraction,
  );
}
