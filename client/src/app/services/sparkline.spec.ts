import {
  GAUGE_START_DEG,
  GAUGE_SWEEP_DEG,
  SeriesPoint,
  arcPath,
  autoScale,
  buildSeries,
  fixedScale,
  gaugeFraction,
  gaugeValueArc,
  polarPoint,
} from './sparkline';

const VIEWPORT = { width: 100, height: 20, padding: 0 };

function point(t: number, value: number | null, provisional = false): SeriesPoint {
  return { t, value, provisional };
}

describe('autoScale', () => {
  it('falls back to a usable range when there is no data', () => {
    const scale = autoScale([], { minSpan: 10 });

    expect(scale.max - scale.min).toBeCloseTo(10);
    expect(Number.isFinite(scale.min)).toBe(true);
  });

  it('never returns a zero-height range for a flat series', () => {
    // Dividing by this is what would produce NaN coordinates.
    const scale = autoScale([50, 50, 50], { minSpan: 4 });

    expect(scale.max).toBeGreaterThan(scale.min);
    expect(scale.max - scale.min).toBeCloseTo(4);
  });

  it('widens to include values the data never reached', () => {
    // Speed axis must always show the 0-80 band, even on a slow truck.
    const scale = autoScale([12, 15], { include: [0, 80], hardMin: 0 });

    expect(scale.min).toBe(0);
    expect(scale.max).toBeGreaterThanOrEqual(80);
  });

  it('respects hard bounds', () => {
    const scale = autoScale([-30, 400], { hardMin: 0, hardMax: 100 });

    expect(scale.min).toBe(0);
    expect(scale.max).toBe(100);
  });

  it('ignores nulls and non-finite values', () => {
    const scale = autoScale([null, undefined, Number.NaN, 10, 20], { minSpan: 1 });

    expect(scale.min).toBe(10);
    expect(scale.max).toBe(20);
  });
});

describe('fixedScale', () => {
  it('expands a degenerate range', () => {
    expect(fixedScale(5, 5).max).toBeGreaterThan(5);
  });
});

describe('buildSeries', () => {
  const scale = fixedScale(0, 100);

  it('produces nothing for an empty series', () => {
    const geometry = buildSeries([], { ...VIEWPORT, scale });

    expect(geometry.solid).toEqual([]);
    expect(geometry.provisional).toEqual([]);
    expect(geometry.area).toEqual([]);
    expect(geometry.last).toBeNull();
  });

  it('renders a single point as a visible dot rather than an empty path', () => {
    const geometry = buildSeries([point(1000, 50)], { ...VIEWPORT, scale });

    expect(geometry.solid).toHaveLength(1);
    expect(geometry.solid[0]).toMatch(/^M .* L /);
    // No area for a single point — there is no region to fill.
    expect(geometry.area).toEqual([]);
    expect(geometry.last?.value).toBe(50);
  });

  it('maps time to x and value to y, with y inverted', () => {
    const geometry = buildSeries([point(0, 0), point(100, 100)], {
      ...VIEWPORT,
      scale,
      domain: { from: 0, to: 100 },
    });

    // 0% at the bottom (y = height), 100% at the top (y = 0).
    expect(geometry.solid[0]).toBe('M 0,20 L 100,0');
  });

  it('breaks the line at a null instead of interpolating across it', () => {
    const geometry = buildSeries([point(0, 10), point(50, null), point(100, 90)], {
      ...VIEWPORT,
      scale,
      domain: { from: 0, to: 100 },
    });

    expect(geometry.solid).toHaveLength(2);
    // Two separate area subpaths would also be wrong here: each run has one
    // point, so neither can be filled.
    expect(geometry.area).toEqual([]);
  });

  it('draws held values dashed and measured values solid', () => {
    const geometry = buildSeries(
      [point(0, 10), point(25, 12), point(50, 12, true), point(75, 30), point(100, 40)],
      { ...VIEWPORT, scale, domain: { from: 0, to: 100 } },
    );

    expect(geometry.provisional.length).toBeGreaterThan(0);
    expect(geometry.solid.length).toBeGreaterThan(0);
  });

  it('treats a segment as held when either of its endpoints is', () => {
    // The transition into and out of a sensor fault was not measured either, so
    // a lone held point dashes the segments on both sides of it.
    const geometry = buildSeries([point(0, 10), point(50, 10, true), point(100, 40)], {
      ...VIEWPORT,
      scale,
      domain: { from: 0, to: 100 },
    });

    expect(geometry.solid).toEqual([]);
    expect(geometry.provisional).toHaveLength(1);
  });

  it('shares the boundary point between a solid and a dashed run', () => {
    // Without this the line shows a gap wherever a sensor fault starts.
    const geometry = buildSeries(
      [point(0, 0), point(50, 0), point(100, 0, true)],
      { ...VIEWPORT, scale, domain: { from: 0, to: 100 } },
    );

    const solid = geometry.solid.join(' ');
    const dashed = geometry.provisional.join(' ');

    // x=50 is the last measured point and the first endpoint of the held run.
    expect(solid).toContain('50,20');
    expect(dashed).toContain('50,20');
  });

  it('clamps values outside the scale instead of drawing off-canvas', () => {
    const geometry = buildSeries([point(0, -50), point(100, 500)], {
      ...VIEWPORT,
      scale,
      domain: { from: 0, to: 100 },
    });

    expect(geometry.solid[0]).toBe('M 0,20 L 100,0');
  });

  it('closes the area subpath to the baseline', () => {
    const geometry = buildSeries([point(0, 50), point(100, 50)], {
      ...VIEWPORT,
      scale,
      domain: { from: 0, to: 100 },
    });

    expect(geometry.area).toHaveLength(1);
    expect(geometry.area[0]).toMatch(/Z$/);
  });

  it('survives a domain with no width', () => {
    const geometry = buildSeries([point(500, 10), point(500, 20)], {
      ...VIEWPORT,
      scale,
      domain: { from: 500, to: 500 },
    });

    expect(geometry.solid.join(' ')).not.toContain('NaN');
  });

  it('drops points with a non-finite timestamp', () => {
    const geometry = buildSeries([point(Number.NaN, 10), point(100, 20)], {
      ...VIEWPORT,
      scale,
    });

    expect(geometry.last?.value).toBe(20);
    expect(geometry.solid.join(' ')).not.toContain('NaN');
  });
});

describe('gauge geometry', () => {
  it('places 0 degrees at 12 o clock and increases clockwise', () => {
    expect(polarPoint(0, 0, 10, 0)).toEqual({ x: expect.closeTo(0), y: expect.closeTo(-10) });
    expect(polarPoint(0, 0, 10, 90)).toEqual({ x: expect.closeTo(10), y: expect.closeTo(0) });
    expect(polarPoint(0, 0, 10, 180)).toEqual({ x: expect.closeTo(0), y: expect.closeTo(10) });
  });

  it('leaves the gap at the bottom of the dial', () => {
    // 225 deg is bottom-left, 495 (=135) is bottom-right.
    const start = polarPoint(50, 50, 40, GAUGE_START_DEG);
    const end = polarPoint(50, 50, 40, GAUGE_START_DEG + GAUGE_SWEEP_DEG);

    expect(start.x).toBeLessThan(50);
    expect(end.x).toBeGreaterThan(50);
    expect(start.y).toBeGreaterThan(50);
    expect(end.y).toBeGreaterThan(50);
  });

  it('sets the large-arc flag once past a half turn', () => {
    expect(arcPath(0, 0, 10, 0, 90)).toContain('0 0 1');
    expect(arcPath(0, 0, 10, 0, 270)).toContain('0 1 1');
  });

  it('returns an empty path for a zero sweep', () => {
    expect(arcPath(0, 0, 10, 90, 90)).toBe('');
  });

  it('reads a missing value as empty, not as zero', () => {
    const scale = fixedScale(0, 100);

    expect(gaugeFraction(null, scale)).toBe(0);
    expect(gaugeValueArc(50, 50, 40, null, scale)).toBe('');
  });

  it('maps a value to its fraction of the scale and clamps out of range', () => {
    const scale = fixedScale(20, 40);

    expect(gaugeFraction(30, scale)).toBeCloseTo(0.5);
    expect(gaugeFraction(0, scale)).toBe(0);
    expect(gaugeFraction(999, scale)).toBe(1);
  });
});
