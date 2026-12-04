// 目标页面的匹配规则：Chrome match pattern 的归一化、权限 origin、URL 匹配。
// 注意：Chrome 的 match pattern / host permission 不支持端口，端口会被忽略。

export const DEFAULT_TARGETS = [
  "https://studyvideoh5.zhihuishu.com/*",
  "https://onlineexamh5new.zhihuishu.com/*",
  "https://onlineexamh5.zhihuishu.com/*",
];

const SCHEMES = new Set(["http", "https", "*"]);
const HOST_RE = /^(\*|\*\.[A-Za-z0-9.-]+|[A-Za-z0-9.-]+)$/;

function validHost(host) {
  if (!HOST_RE.test(host)) return false;
  if (host === "*") return true;
  if (host.startsWith("*.")) {
    const base = host.slice(2);
    return !!base && !base.includes("*") && !base.startsWith(".");
  }
  return !host.includes("..") && !host.startsWith(".") && !host.endsWith(".");
}

/**
 * 把用户输入归一化成 chrome.scripting 可接受的 match pattern。
 * - 没有 scheme 时按 *:// 处理（同时匹配 http/https）
 * - 没有 path 时补 /*
 * - 去掉端口（Chrome 的匹配规则不支持端口）
 * - 支持 *://*.example.com/*、http://192.168.1.5/* 等
 */
export function normalizePattern(input) {
  let s = String(input || "").trim().replace(/\s+/g, "");
  if (!s) return null;

  // 粘贴完整 URL 时去掉 query / fragment（match pattern 不支持）
  s = s.replace(/[?#].*$/, "");

  if (!/^[a-z*]+:\/\//i.test(s)) s = "*://" + s;

  const m = s.match(/^([a-z*]+):\/\/([^/]+)(\/[^\s]*)?$/i);
  if (!m) return null;

  const scheme = m[1].toLowerCase();
  if (!SCHEMES.has(scheme)) return null;

  let host = m[2].toLowerCase().replace(/:\d+$/, "");
  if (!validHost(host)) return null;

  let path = m[3] || "/*";
  if (!path.startsWith("/")) return null;
  if (path === "/") path = "/*";
  // match pattern 里不能带 query / fragment；粘贴完整 URL 时去掉
  const cut = path.search(/[?#]/);
  if (cut >= 0) path = path.slice(0, cut) || "/*";
  if (!path.startsWith("/")) return null;

  return `${scheme}://${host}${path}`;
}

/** 归一化一组规则，去重，丢弃非法项 */
export function normalizeTargets(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const p = normalizePattern(item);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * 把 *:// 规则展开成 http/https 两条。
 * 权限判断和动态注册按 scheme 分别处理，避免 Chrome 对 *:// 权限包含关系
 * 的处理差异导致自定义站点没有被注入。
 */
export function schemeVariants(pattern) {
  const p = normalizePattern(pattern);
  if (!p) return [];
  if (p.startsWith("*://")) {
    const rest = p.slice(4);
    return ["http://" + rest, "https://" + rest];
  }
  return [p];
}

/** 从 match pattern 取 host 权限 origin（去掉 path），用于 permissions.request/contains */
export function originPatternOf(pattern) {
  const p = normalizePattern(pattern);
  if (!p) return null;
  const m = p.match(/^([a-z*]+):\/\/([^/]+)\//i);
  return m ? `${m[1]}://${m[2]}/*` : null;
}

/** 当前页面的 host 级规则（用于“将本页加入目标”），端口忽略 */
export function patternFromUrl(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const host = u.hostname.toLowerCase();
    if (!validHost(host)) return null;
    return `${u.protocol}//${host}/*`;
  } catch {
    return null;
  }
}

function pathMatches(patternPath, actualPath) {
  const re = new RegExp(
    "^" +
      String(patternPath)
        .split("*")
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*") +
      "$"
  );
  return re.test(actualPath);
}

/** URL 是否命中任意一条目标规则 */
export function matchTarget(url, patterns) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;

  const host = u.hostname.toLowerCase();
  const path = u.pathname || "/";

  for (const raw of Array.isArray(patterns) ? patterns : []) {
    const p = normalizePattern(raw);
    if (!p) continue;
    const m = p.match(/^([a-z*]+):\/\/([^/]+)(\/.*)$/);
    if (!m) continue;

    const scheme = m[1];
    if (scheme !== "*" && `${scheme}:` !== u.protocol) continue;

    const phost = m[2];
    if (phost === "*") {
      // any host
    } else if (phost.startsWith("*.")) {
      const base = phost.slice(2);
      if (host !== base && !host.endsWith("." + base)) continue;
    } else if (host !== phost) {
      continue;
    }

    if (!pathMatches(m[3], path)) continue;
    return true;
  }
  return false;
}
