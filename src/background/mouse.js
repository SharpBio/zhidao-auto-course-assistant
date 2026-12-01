// 拟人鼠标：最小加加速度轨迹 + 弧线 + 噪声 + overshoot + 高斯落点
import { clamp, rand, gaussian, round2, sleep } from "../shared/util.js";
import { send } from "./cdp.js";

const minJerk = (s) => 10 * s ** 3 - 15 * s ** 4 + 6 * s ** 5;

/**
 * 生成 from -> to 的轨迹点。每个点带 dt（到达该点相对上一点的耗时，ms）。
 * 主体按 min-jerk 采样，峰值速度由位移反推，保证 500px 不会是 5ms 瞬移。
 */
export function buildPath(from, to, viewport, opts = {}) {
  const short = !!opts.short;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const D = Math.hypot(dx, dy);
  if (D < 1.5) return [{ x: to.x, y: to.y, dt: 10 }];

  const ux = dx / D;
  const uy = dy / D;
  const px = -uy; // 单位法向
  const py = ux;

  const vBase = clamp(0.6 + D / 1200, 0.6, 1.5); // px/ms
  const vPeak = vBase * rand(0.9, 1.15);
  const T = clamp((1.875 * D) / vPeak, short ? 70 : 180, short ? 170 : 1400);

  const bowAmp = rand(-1, 1) * clamp(D * 0.035, 1.5, 40) * (short ? 0.35 : 1);
  const noiseAmp = rand(0.5, 1.8);
  const noiseFreq = rand(1.2, 3.5);
  const phase = rand(0, Math.PI * 2);

  // 15%~20% 概率冲过头再回退（只对足够长的位移）
  const overshoot =
    !short && !opts.noOvershoot && D > 90 && Math.random() < 0.175;
  const overDist = overshoot ? D * rand(0.03, 0.09) : 0;
  const main = overshoot
    ? {
        x: clamp(to.x + ux * overDist, 2, viewport.w - 2),
        y: clamp(to.y + uy * overDist, 2, viewport.h - 2),
      }
    : to;

  const pts = [];
  let t = 0;
  let prevT = 0;
  while (t < T) {
    const s = t / T;
    const p = minJerk(s);
    const env = Math.sin(Math.PI * s); // 端点处归零，噪声不破坏起终点
    const n = Math.sin(2 * Math.PI * noiseFreq * s + phase) * noiseAmp * env;
    const off = bowAmp * env + n;
    pts.push({
      x: clamp(from.x + (main.x - from.x) * p + px * off, 1, viewport.w - 1),
      y: clamp(from.y + (main.y - from.y) * p + py * off, 1, viewport.h - 1),
      dt: Math.max(1, t - prevT),
    });
    prevT = t;
    t += rand(short ? 6 : 8, short ? 11 : 16);
  }
  pts.push({ x: main.x, y: main.y, dt: Math.max(1, T - prevT) });

  if (overshoot) {
    const Tr = rand(90, 180);
    let t2 = 0;
    let p2 = 0;
    while (t2 < Tr) {
      const s = t2 / Tr;
      const q = minJerk(s);
      pts.push({
        x: main.x + (to.x - main.x) * q,
        y: main.y + (to.y - main.y) * q,
        dt: Math.max(1, t2 - p2),
      });
      p2 = t2;
      t2 += rand(7, 13);
    }
    pts.push({ x: to.x, y: to.y, dt: Math.max(1, Tr - p2) });
  }

  // 最终落点精确等于目标
  pts.push({ x: to.x, y: to.y, dt: 0 });
  return pts;
}

/** 高斯落点：永不点几何中心，偏移幅度限制在 2~8px，并留在元素内缩 3px 的范围内 */
export function pickPoint(rect) {
  const inset = Math.min(3, rect.w * 0.15, rect.h * 0.15);
  const sigma = clamp(Math.min(rect.w, rect.h) / 6, 1.1, 3);
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;

  let dx = gaussian() * sigma;
  let dy = gaussian() * sigma;
  const mag = Math.hypot(dx, dy);
  const maxOff = Math.min(8, Math.max(2, Math.min(rect.w, rect.h) * 0.25));
  if (mag > maxOff) {
    dx *= maxOff / mag;
    dy *= maxOff / mag;
  }

  const x = clamp(cx + dx, rect.x + inset, rect.x + rect.w - inset);
  const y = clamp(cy + dy, rect.y + inset, rect.y + rect.h - inset);
  return { x, y };
}

function randomStart(viewport, target) {
  const minDist = Math.min(300, Math.max(120, viewport.w * 0.2));
  for (let i = 0; i < 30; i++) {
    const x = rand(viewport.w * 0.12, viewport.w * 0.88);
    const y = rand(viewport.h * 0.12, viewport.h * 0.88);
    if (Math.hypot(x - target.x, y - target.y) > minDist) return { x, y };
  }
  return { x: viewport.w * 0.5, y: viewport.h * 0.92 };
}

async function travel(tabId, from, to, viewport, opts) {
  const pts = buildPath(from, to, viewport, opts);
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    await send(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: round2(p.x),
      y: round2(p.y),
      button: "none",
      buttons: 0,
    });
    if (i < pts.length - 1 && p.dt > 0) {
      await sleep(clamp(p.dt + rand(-1, 2), 3, 20));
    }
  }
}

async function press(tabId, target) {
  const x = round2(target.x);
  const y = round2(target.y);
  await send(tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await sleep(rand(40, 90));
  await send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
}

export class Pointer {
  constructor() {
    this.pos = null;
    this.didIdle = false;
  }

  reset() {
    this.pos = null;
    this.didIdle = false;
  }

  async click(tabId, rect, viewport, opts = {}) {
    if (!rect || rect.w < 2 || rect.h < 2) throw new Error("无效的点击区域");
    if (!viewport || viewport.w < 10 || viewport.h < 10) throw new Error("无效的视口");

    const target = opts.center
      ? { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
      : pickPoint(rect);

    if (
      this.pos &&
      (this.pos.x < 0 ||
        this.pos.y < 0 ||
        this.pos.x > viewport.w ||
        this.pos.y > viewport.h)
    ) {
      this.pos = null;
    }

    if (!this.pos) this.pos = randomStart(viewport, target);

    // 自动下一集这类“悬浮控制条”按钮，不能先随机晃开，
    // 否则控制条会在移动过程中消失，最后点到隐藏状态下的旧坐标。
    if (!opts.skipIdle) {
      if (!this.didIdle) {
        // 首次移动：先随机晃两步再过去
        this.didIdle = true;
        const idle = {
          x: clamp(this.pos.x + rand(-70, 70), 10, viewport.w - 10),
          y: clamp(this.pos.y + rand(-50, 50), 10, viewport.h - 10),
        };
        await travel(tabId, this.pos, idle, viewport, { short: true });
        this.pos = idle;
        await sleep(rand(40, 120));
      } else if (Math.random() < 0.25) {
        const w = {
          x: clamp(this.pos.x + rand(-30, 30), 10, viewport.w - 10),
          y: clamp(this.pos.y + rand(-20, 20), 10, viewport.h - 10),
        };
        await travel(tabId, this.pos, w, viewport, { short: true });
        this.pos = w;
        await sleep(rand(30, 90));
      }
    }

    await travel(tabId, this.pos, target, viewport, {
      noOvershoot: !!opts.noOvershoot,
    });
    this.pos = target;

    // 到位后悬停 100~400ms 再按下
    await sleep(rand(100, 400));
    await press(tabId, target);
    return target;
  }
}
