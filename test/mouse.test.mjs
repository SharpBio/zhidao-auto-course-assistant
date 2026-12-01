import assert from "node:assert/strict";
import { buildPath, pickPoint } from "../src/background/mouse.js";

const viewport = { w: 1280, h: 800 };
const N = 3000;

let overshoots = 0;
let peakMin = Infinity;
let peakMax = 0;
let durMin = Infinity;
let durMax = 0;
let devMin = Infinity;
let devMax = 0;
let badDt = 0;

for (let i = 0; i < N; i++) {
  const from = { x: 80 + Math.random() * 300, y: 80 + Math.random() * 300 };
  const to = { x: 500 + Math.random() * 700, y: 200 + Math.random() * 500 };

  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const D = Math.hypot(dx, dy);
  const ux = dx / D;
  const uy = dy / D;

  const pts = buildPath(from, to, viewport, {});
  assert.ok(pts.length > 5, "path too short");

  let dur = 0;
  let peak = 0;
  let maxProj = -Infinity;
  let maxDev = 0;

  for (let k = 0; k < pts.length; k++) {
    const p = pts[k];
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), "NaN point");
    assert.ok(p.x >= 0 && p.x <= viewport.w, "x out of viewport");
    assert.ok(p.y >= 0 && p.y <= viewport.h, "y out of viewport");
    if (p.dt < 0 || p.dt > 25) badDt++;
    dur += p.dt;

    if (k > 0) {
      const ddx = p.x - pts[k - 1].x;
      const ddy = p.y - pts[k - 1].y;
      const dt = Math.max(1, p.dt);
      peak = Math.max(peak, Math.hypot(ddx, ddy) / dt);
    }

    const proj = (p.x - from.x) * ux + (p.y - from.y) * uy;
    maxProj = Math.max(maxProj, proj);
    const dev = Math.abs((p.x - from.x) * -uy + (p.y - from.y) * ux);
    maxDev = Math.max(maxDev, dev);
  }

  if (maxProj > D + 1) overshoots++;
  peakMin = Math.min(peakMin, peak);
  peakMax = Math.max(peakMax, peak);
  durMin = Math.min(durMin, dur);
  durMax = Math.max(durMax, dur);
  devMin = Math.min(devMin, maxDev);
  devMax = Math.max(devMax, maxDev);
}

const overshootRate = overshoots / N;

// 高斯落点
let maxOff = 0;
const rect = { x: 400, y: 300, w: 180, h: 60 };
for (let i = 0; i < 2000; i++) {
  const p = pickPoint(rect);
  assert.ok(p.x >= rect.x && p.x <= rect.x + rect.w);
  assert.ok(p.y >= rect.y && p.y <= rect.y + rect.h);
  const off = Math.hypot(p.x - (rect.x + rect.w / 2), p.y - (rect.y + rect.h / 2));
  maxOff = Math.max(maxOff, off);
}
assert.ok(maxOff <= 8.2, `click offset too large: ${maxOff}`);

assert.ok(overshootRate > 0.12 && overshootRate < 0.24, `overshoot rate ${overshootRate}`);
assert.ok(peakMin > 0.3, `peak min ${peakMin}`);
assert.ok(peakMax < 2.2, `peak max ${peakMax}`);
assert.ok(durMin > 120 && durMax < 2200, `duration ${durMin}..${durMax}`);
assert.ok(devMin > 0.2, `straightest path deviation ${devMin}`);
assert.equal(badDt, 0);

console.log("ok");
console.log("  overshoot rate:", (overshootRate * 100).toFixed(1) + "%");
console.log("  peak speed:", peakMin.toFixed(2), "..", peakMax.toFixed(2), "px/ms");
console.log("  duration:", Math.round(durMin), "..", Math.round(durMax), "ms");
console.log("  chord deviation:", devMin.toFixed(2), "..", devMax.toFixed(2), "px");
console.log("  max click offset:", maxOff.toFixed(2), "px");
