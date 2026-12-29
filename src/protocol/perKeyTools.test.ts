import { describe, expect, it } from 'vitest';
import { MK75_KEYS } from '../device/mk75Layout';
import { colourwayFill, gradient, mirrorHorizontal, REGIONS, sampleStops, shiftHorizontal, sideLightPreviewFrame } from './perKeyTools';

const idx = (l: string) => MK75_KEYS.find((k) => k.label === l)!.index;

describe('per-key tools', () => {
  it('samples multi-stop gradients', () => {
    expect(sampleStops([[0, 0, 0], [255, 255, 255]], 0.5)).toEqual([128, 128, 128]);
    expect(sampleStops([[255, 0, 0], [0, 255, 0], [0, 0, 255]], 1)).toEqual([0, 0, 255]);
  });
  it('horizontal gradient runs left (Esc) to right (Delete)', () => {
    const g = gradient([[255, 0, 0], [0, 0, 255]], 'horizontal');
    expect(Object.keys(g)).toHaveLength(MK75_KEYS.length);
    expect(g[idx('Esc')]).toEqual([255, 0, 0]);
    expect(g[idx('Delete')]).toEqual([0, 0, 255]);
    expect(g[idx('G')][0]).toBeGreaterThan(50); // middle is a mix
    expect(g[idx('G')][2]).toBeGreaterThan(50);
  });
  it('radial gradient starts at the origin key and only colours the targets', () => {
    const keys = REGIONS.find((r) => r.id === 'letters')!.keys;
    const g = gradient([[255, 255, 255], [0, 0, 0]], 'radial', keys, idx('G'));
    expect(g[idx('G')]).toEqual([255, 255, 255]);
    expect(g[idx('Esc')]).toBeUndefined();
    expect(Object.keys(g)).toHaveLength(26);
  });
  it('regions and colourway fills', () => {
    expect(REGIONS.find((r) => r.id === 'wasd')!.keys).toHaveLength(8);
    expect(REGIONS.find((r) => r.id === 'frow')!.keys).toHaveLength(13);
    const f = colourwayFill('green-orange');
    expect(f[idx('A')]).toEqual([64, 220, 170]);
    expect(f[idx('Esc')]).toEqual([255, 120, 0]);
    expect(f[idx('Tab')]).toEqual([30, 120, 60]);
  });

  it('mirrorHorizontal swaps symmetric keys cleanly and shiftHorizontal wraps within rows (feature 07)', () => {
    const start = { [idx('Esc')]: [255, 0, 0] as [number, number, number], [idx('Q')]: [0, 255, 0] as [number, number, number] };
    const mirrored = mirrorHorizontal(start);
    expect(mirrored[idx('Esc')]).toBeUndefined();
    expect(mirrored[idx('F12')]).toEqual([255, 0, 0]); // rightmost key on the F-row (knob is not a key)
    // Mirroring twice restores the original layout.
    expect(mirrorHorizontal(mirrored)).toEqual(start);

    const shifted = shiftHorizontal({ [idx('Q')]: [10, 20, 30] }, 1);
    expect(shifted[idx('W')]).toEqual([10, 20, 30]);
    expect(shiftHorizontal(shifted, -1)[idx('Q')]).toEqual([10, 20, 30]);
  });

  it('sideLightPreviewFrame produces valid RGBs for all 5 modes x 7 colours x 5 levels (feature 07)', () => {
    for (let mode = 0; mode < 5; mode++) {
      for (let colour = 0; colour < 7; colour++) {
        for (let level = 0; level < 5; level++) {
          const frame = sideLightPreviewFrame({ mode, colour, brightness: level, speed: level }, 0.75, 8);
          expect(frame).toHaveLength(8);
          for (const [r, g, b] of frame) {
            expect(r).toBeGreaterThanOrEqual(0);
            expect(r).toBeLessThanOrEqual(255);
            expect(g).toBeGreaterThanOrEqual(0);
            expect(g).toBeLessThanOrEqual(255);
            expect(b).toBeGreaterThanOrEqual(0);
            expect(b).toBeLessThanOrEqual(255);
            if (mode === 0) expect([r, g, b]).toEqual([0, 0, 0]);
          }
        }
      }
    }
  });
});
