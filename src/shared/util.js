export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

export const rand = (a, b) => a + Math.random() * (b - a);

export const round2 = (n) => Math.round(n * 100) / 100;

// Box-Muller，标准正态
export function gaussian() {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export function setEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

export function uniq(arr) {
  return [...new Set(arr)];
}

// 全角 Ａ-Ｚ 归一化后提取字母；选项数量不固定，支持 A-Z
export function normalizeLetters(text) {
  const s = String(text == null ? "" : text).replace(/[Ａ-Ｚ]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) - 0xfee0)
  );
  return uniq((s.match(/[A-Z]/g) || []).map((c) => c.toUpperCase()));
}

export function originPattern(baseUrl) {
  try {
    const u = new URL(String(baseUrl).trim());
    if (!/^https?:$/.test(u.protocol)) return null;
    return `${u.protocol}//${u.host}/*`;
  } catch {
    return null;
  }
}
