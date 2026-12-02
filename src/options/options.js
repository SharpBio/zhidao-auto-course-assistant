import {
  DEFAULT_TARGETS,
  normalizePattern,
  normalizeTargets,
  originPatternOf,
  patternFromUrl,
  schemeVariants,
} from "../shared/targets.js";

const $ = (id) => document.getElementById(id);

const DEFAULTS = {
  enabled: true,
  autoCorrect: true,
  dryRun: false,
  autoResumeVideo: true,
  autoNext: true,
  nextSelector: "",
  catalogAuto: true,
  catalogSelector: "",
  captchaAuto: true,
  verifyDelayMs: 10000,
  scanIntervalSec: 120,
  targetPatterns: DEFAULT_TARGETS.slice(),
  llm: {
    baseUrl: "https://api.deepseek.com",
    apiKey: "",
    model: "deepseek-chat",
    temperature: 0,
    timeoutMs: 30000,
  },
};

const TYPE_NAME = {
  single: "单选题",
  multi: "多选题",
  judge: "判断题",
};

let debugTabId = null;
let debugTimer = null;
let debugTick = 0;
let debugLoading = false;
let lastDebugText = "";
let lastDebug = null;
let targetsDirty = false;

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

function originPattern(baseUrl) {
  try {
    const u = new URL(String(baseUrl).trim());
    if (!/^https?:$/.test(u.protocol)) return null;
    return `${u.protocol}//${u.hostname}/*`;
  } catch {
    return null;
  }
}

/** 一条目标规则是否完整授权；*:// 要求 http 和 https 都拿到 */
async function targetGranted(pattern) {
  const variants = schemeVariants(pattern);
  if (!variants.length) return false;
  for (const v of variants) {
    const o = originPatternOf(v);
    try {
      if (!o || (!(await chrome.permissions.contains({ origins: [o] })) &&
          !(await chrome.permissions.contains({ origins: [v] })))) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function setMsg(text, isError = false) {
  const el = $("msg");
  el.textContent = text || "";
  el.classList.toggle("error", !!isError);
}

function setDebugMsg(text, isError = false) {
  const el = $("debugMsg");
  el.textContent = text || "";
  el.classList.toggle("error", !!isError);
}

async function bg(msg) {
  const res = await chrome.runtime.sendMessage(msg);
  if (res && res.error) throw new Error(res.error);
  return res;
}

function collect() {
  const verifySec = clamp(Number($("verify").value) || 10, 1, 60);
  const scanSec = clamp(Number($("scan").value) || 120, 60, 1800);
  const tempRaw = Number($("temperature").value);
  const temperature = Number.isFinite(tempRaw) ? clamp(tempRaw, 0, 1.5) : 0;
  const timeoutSec = clamp(Number($("timeout").value) || 30, 5, 120);

  const rawTargets = $("targets")
    .value.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const invalid = [];
  const targetPatterns = [];
  rawTargets.forEach((line, i) => {
    const p = normalizePattern(line);
    if (!p) {
      invalid.push(`第 ${i + 1} 行：${line}`);
    } else if (!targetPatterns.includes(p)) {
      targetPatterns.push(p);
    }
  });
  if (invalid.length) {
    throw new Error("目标页面格式不正确：" + invalid.join("；"));
  }

  return {
    enabled: $("enabled").checked,
    autoCorrect: $("autoCorrect").checked,
    dryRun: $("dryRun").checked,
    autoResumeVideo: $("autoResumeVideo").checked,
    autoNext: $("autoNext").checked,
    nextSelector: $("nextSelector").value.trim(),
    catalogAuto: $("catalogAuto").checked,
    catalogSelector: $("catalogSelector").value.trim(),
    captchaAuto: $("captchaAuto").checked,
    verifyDelayMs: Math.round(verifySec * 1000),
    scanIntervalSec: Math.round(scanSec),
    targetPatterns,
    llm: {
      baseUrl: $("baseUrl").value.trim(),
      apiKey: $("apiKey").value.trim(),
      model: $("model").value.trim() || "deepseek-chat",
      temperature,
      timeoutMs: Math.round(timeoutSec * 1000),
    },
  };
}

async function save(showMessage = true) {
  const patch = collect();

  // 必须在用户手势里直接调用，不能先 await 其它东西
  const origins = new Set();
  if (patch.llm.apiKey) {
    const apiPattern = originPattern(patch.llm.baseUrl);
    if (apiPattern) origins.add(apiPattern);
  }
  for (const p of patch.targetPatterns) {
    for (const v of schemeVariants(p)) {
      const o = originPatternOf(v);
      if (o) origins.add(o);
    }
  }
  if (origins.size) {
    try {
      await chrome.permissions.request({ origins: [...origins] });
    } catch {
      // 用户拒绝时继续保存，测试连接 / 调试页会给出明确错误
    }
  }

  const { settings } = await chrome.storage.local.get("settings");

  // 如果用户没改过目标页输入框，以存储里的最新列表为准，
  // 避免 Popup / 调试页刚加入的目标被这次保存覆盖掉。
  const latestTargets = Array.isArray(settings?.targetPatterns)
    ? normalizeTargets(settings.targetPatterns)
    : patch.targetPatterns;
  const effectiveTargets = targetsDirty ? patch.targetPatterns : latestTargets;
  patch.targetPatterns = effectiveTargets;

  const merged = Object.assign({}, DEFAULTS, settings || {});
  merged.llm = Object.assign(
    {},
    DEFAULTS.llm,
    (settings && settings.llm) || {},
    patch.llm
  );
  Object.assign(merged, {
    enabled: patch.enabled,
    autoCorrect: patch.autoCorrect,
    dryRun: patch.dryRun,
    autoResumeVideo: patch.autoResumeVideo,
    autoNext: patch.autoNext,
    nextSelector: patch.nextSelector,
    catalogAuto: patch.catalogAuto,
    catalogSelector: patch.catalogSelector,
    captchaAuto: patch.captchaAuto,
    verifyDelayMs: patch.verifyDelayMs,
    scanIntervalSec: patch.scanIntervalSec,
    targetPatterns: effectiveTargets,
  });

  await chrome.storage.local.set({ settings: merged });
  await chrome.runtime.sendMessage({ type: "SETTINGS_CHANGED" });

  const denied = [];
  for (const p of effectiveTargets) {
    if (!(await targetGranted(p))) denied.push(p);
  }
  if (showMessage) {
    if (denied.length) {
      setMsg(
        "已保存，但这些目标未完整授权（可能不会注入）：" + denied.join("、"),
        true
      );
    } else {
      setMsg("已保存");
    }
  }
  $("targets").value = effectiveTargets.join("\n");
  targetsDirty = false;
  if (debugTabId) refreshDebug();
  return merged;
}

function formatLog(e) {
  const time = new Date(e.at || Date.now()).toLocaleString();
  const parts = [
    e.level || "info",
    e.type || "",
    e.q ? `Q:${e.q}` : "",
    e.order ? `order=${e.order}` : "",
    e.clicked ? `clicked=${e.clicked}` : "",
    e.chosen ? `chosen=${e.chosen}` : "",
    e.selectedBy ? `selectedBy=${e.selectedBy}` : "",
    e.correct ? `correct=${e.correct}` : "",
    e.feedback ? `feedback=${e.feedback}` : "",
    e.answerText ? `answer=${e.answerText}` : "",
    e.build ? `build=${e.build}` : "",
    e.fixed ? "已纠正" : "",
    e.ms ? `${e.ms}ms` : "",
    e.nextAttempts ? `attempts=${e.nextAttempts}` : "",
    e.nextSelector ? `selector=${e.nextSelector}` : "",
    e.nextButtonFound ? "buttonFound" : "",
    e.nextButton ? `button=${e.nextButton}` : "",
    e.nextFromSelector ? "fromSelector" : "",
    e.nextHovered ? "hovered" : "",
    e.nextCovered ? `covered=${e.nextHitTop || "其他元素"}` : "",
    e.nextDialog ? "弹窗未关闭" : "",
    e.nextLastError ? `last=${e.nextLastError}` : "",
    e.nextErrors ? `trace=${e.nextErrors}` : "",
    e.nextUrl ? `url=${e.nextUrl}` : "",
    e.nextBtn ? `nextBtn=${e.nextBtn}` : "",
    e.nextVideo ? `video=${e.nextVideo}` : "",
    e.note || "",
  ].filter(Boolean);
  return `${time}  ${parts.join("  ")}`;
}

async function refreshLogs() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_LOGS" });
    const logs = res?.logs || [];
    $("logs").textContent =
      logs.slice(0, 200).map(formatLog).join("\n") || "（暂无记录）";
  } catch {
    $("logs").textContent = "读取日志失败";
  }
}

async function refreshTabList() {
  const sel = $("debugTab");
  let tabs = [];
  try {
    const res = await chrome.runtime.sendMessage({ type: "LIST_TABS" });
    tabs = res?.tabs || [];
  } catch {
    tabs = [];
  }

  tabs.sort(
    (a, b) =>
      Number(b.target) - Number(a.target) ||
      (b.lastAccessed || 0) - (a.lastAccessed || 0)
  );
  const prev = debugTabId;

  sel.textContent = "";
  if (!tabs.length) {
    debugTabId = null;
    sel.disabled = true;
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "（没有可调试的网页，先打开课程页）";
    sel.appendChild(opt);
    return;
  }

  sel.disabled = false;
  for (const t of tabs) {
    const opt = document.createElement("option");
    opt.value = String(t.id);
    opt.textContent = `${t.target ? "● " : "○ "}${t.title || "(无标题)"}  ·  ${
      t.url
    }`;
    sel.appendChild(opt);
  }

  const found = tabs.find((t) => t.id === prev);
  debugTabId = found ? prev : tabs[0].id;
  sel.value = String(debugTabId);
}

function renderSummary(r) {
  const box = $("debugSummary");
  box.textContent = "";

  const add = (label, value, ok) => {
    const chip = document.createElement("span");
    chip.className = "chip" + (ok ? " ok" : "");
    const b = document.createElement("b");
    b.textContent = label;
    chip.append(b, document.createTextNode(" " + value));
    box.appendChild(chip);
  };

  add("版本", "v" + r.version);
  add("content", r.content ? "已注入" : "未注入", r.content);
  add("调试器", r.debuggerAttached ? "已连接" : "未连接", r.debuggerAttached);
  add(
    "状态",
    r.busy ? "作答中" : r.paused ? "已暂停" : "空闲",
    !r.busy && !r.paused
  );
  add("目标页", r.isTarget ? "是 ✓" : "不是", r.isTarget);
  add("自动下一集", r.autoNext ? "开" : "关", !!r.autoNext);
  if (r.tab) add("页面权限", r.hostGranted ? "已授权" : "未授权", r.hostGranted);

  if (r.state) {
    add(
      "弹窗",
      `${TYPE_NAME[r.state.type] || r.state.type} · ${
        r.state.answered ? "已判题" : "未判题"
      }`,
      true
    );
    add(
      "正确答案",
      (r.state.correctLetters || []).join("") || "—",
      !!(r.state.correctLetters || []).length
    );
  } else {
    add("弹窗", "无", false);
  }

  const pg = r.state?.page;
  if (pg?.hasVideo) {
    add("视频", pg.paused ? "已暂停" : "播放中", true);
  }

  if (!r.settings?.llm?.apiKey) add("API Key", "未配置", false);
  if (r.paused && r.pauseReason) add("暂停原因", r.pauseReason, false);
}

async function refreshDebug() {
  if (debugLoading) return;
  const box = $("debugState");

  if (!debugTabId) {
    $("debugSummary").textContent = "";
    box.textContent = "没有可调试的网页。";
    lastDebugText = "";
    lastDebug = null;
    $("addTargetDebug").disabled = true;
    return;
  }

  debugLoading = true;
  try {
    const r = await chrome.runtime.sendMessage({
      type: "DEBUG_STATUS",
      tabId: debugTabId,
    });
    if (!r || r.error) {
      box.textContent = "读取失败：" + (r?.error || "未知错误");
      lastDebug = null;
      $("addTargetDebug").disabled = true;
      return;
    }
    lastDebug = r;
    lastDebugText = JSON.stringify(r, null, 2);
    box.textContent = lastDebugText;
    renderSummary(r);

    const canAdd = !!(
      r.tab &&
      /^https?:/i.test(r.tab.url) &&
      (!r.isTarget || !r.hostGranted)
    );
    $("addTargetDebug").disabled = !canAdd;
  } catch (e) {
    box.textContent = "读取失败：" + e.message;
    lastDebug = null;
    $("addTargetDebug").disabled = true;
  } finally {
    debugLoading = false;
  }
}

function stopDebugTimer() {
  if (debugTimer) clearInterval(debugTimer);
  debugTimer = null;
  document.removeEventListener("visibilitychange", onDebugVisibility);
}

function onDebugVisibility() {
  if (document.hidden) return;
  refreshDebug();
  refreshLogs();
}

function startDebugTimer() {
  stopDebugTimer();
  debugTick = 0;
  debugTimer = setInterval(() => {
    if (document.hidden) return;
    debugTick += 1;
    refreshDebug();
    if (debugTick % 2 === 1) refreshLogs();
  }, 2500);
  document.addEventListener("visibilitychange", onDebugVisibility);
}

function activateTab(name, push = true) {
  const isDebug = name === "debug";
  document.querySelectorAll(".tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.tab === name);
  });
  $("panel-settings").hidden = isDebug;
  $("panel-debug").hidden = !isDebug;

  if (isDebug) {
    refreshTabList()
      .then(() => Promise.all([refreshDebug(), refreshLogs()]))
      .catch(() => {});
    startDebugTimer();
  } else {
    stopDebugTimer();
  }

  if (push) {
    try {
      history.replaceState(null, "", isDebug ? "#debug" : "#settings");
    } catch {
      // ignore
    }
  }
}

async function load() {
  const { settings } = await chrome.storage.local.get("settings");
  const s = Object.assign({}, DEFAULTS, settings || {});
  const llm = Object.assign({}, DEFAULTS.llm, (settings && settings.llm) || {});

  $("baseUrl").value = llm.baseUrl || "";
  $("apiKey").value = llm.apiKey || "";
  $("model").value = llm.model || "deepseek-chat";
  $("temperature").value = Number.isFinite(Number(llm.temperature))
    ? Number(llm.temperature)
    : 0;
  $("timeout").value = Math.round((llm.timeoutMs || 30000) / 1000);
  $("enabled").checked = s.enabled !== false;
  $("autoCorrect").checked = s.autoCorrect !== false;
  $("dryRun").checked = !!s.dryRun;
  $("autoResumeVideo").checked = s.autoResumeVideo !== false;
  $("autoNext").checked = s.autoNext !== false;
  $("nextSelector").value = s.nextSelector || "";
  $("catalogAuto").checked = s.catalogAuto !== false;
  $("catalogSelector").value = s.catalogSelector || "";
  $("captchaAuto").checked = s.captchaAuto !== false;
  $("verify").value = Math.round((s.verifyDelayMs || 10000) / 1000);
  $("scan").value = s.scanIntervalSec || 120;
  $("targets").value = (
    Array.isArray(s.targetPatterns) ? s.targetPatterns : DEFAULT_TARGETS
  ).join("\n");
  targetsDirty = false;
  $("version").textContent = "v" + chrome.runtime.getManifest().version;

  await refreshLogs();
  activateTab(location.hash === "#debug" ? "debug" : "settings", false);
}

// ---------- 设置页交互 ----------
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => activateTab(tab.dataset.tab));
});

$("save").addEventListener("click", async () => {
  try {
    await save();
  } catch (e) {
    setMsg("保存失败：" + e.message, true);
  }
});

$("test").addEventListener("click", async () => {
  try {
    await save(false);
    setMsg("测试中…");
    const res = await chrome.runtime.sendMessage({ type: "TEST_LLM" });
    const visionText = res?.vision
      ? res.vision.ok
        ? "视觉识别：支持"
        : `视觉识别：不支持（${res.vision.error || "模型没有识别出测试图"}）`
      : "视觉识别：未检测";
    if (res?.ok) {
      setMsg(
        `文字连接成功：order=${res.plan.order.join("")} confidence=${
          res.plan.confidence
        }；${visionText}`,
        !res.vision?.ok
      );
    } else {
      setMsg(
        `连接失败：${res?.error || "未知错误"}；${visionText}`,
        true
      );
    }
  } catch (e) {
    setMsg("连接失败：" + e.message, true);
  }
});

$("toggleKey").addEventListener("click", () => {
  const input = $("apiKey");
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  $("toggleKey").textContent = show ? "隐藏" : "显示";
});

$("openMock").addEventListener("click", () => {
  window.open("http://localhost:8000/mock/mock.html", "_blank");
  setMsg("需要先在项目根目录运行本地静态服务器（见 README）");
});

$("toDebug").addEventListener("click", () => activateTab("debug"));

$("resetTargets").addEventListener("click", () => {
  $("targets").value = DEFAULT_TARGETS.join("\n");
  targetsDirty = true;
  setMsg("已恢复默认目标页面，点「保存设置」生效");
});

$("targets").addEventListener("input", () => {
  targetsDirty = true;
});

// 从 Popup / 调试页加入目标时，同步更新设置页里的列表（避免再次保存把新目标覆盖掉）
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings) return;
  const next = changes.settings.newValue;
  if (!next) return;
  if (typeof next.enabled === "boolean") $("enabled").checked = next.enabled;
  if (!Array.isArray(next.targetPatterns)) return;
  if (targetsDirty) return;
  $("targets").value = next.targetPatterns.join("\n");
});

// ---------- 调试页交互 ----------
$("debugTab").addEventListener("change", () => {
  const value = Number($("debugTab").value);
  debugTabId = Number.isFinite(value) && value > 0 ? value : null;
  lastDebug = null;
  $("addTargetDebug").disabled = true;
  refreshDebug();
});

async function runDebugAction(fn, okText) {
  if (!debugTabId) {
    setDebugMsg("先选择一个页面", true);
    return;
  }
  setDebugMsg("执行中…");
  try {
    await fn(debugTabId);
    setDebugMsg(okText);
  } catch (e) {
    setDebugMsg(e.message, true);
  }
  await refreshDebug();
  await refreshLogs();
}

$("refreshDebug").addEventListener("click", async () => {
  setDebugMsg("刷新中…");
  await refreshTabList();
  await Promise.all([refreshDebug(), refreshLogs()]);
  setDebugMsg("已刷新");
});

$("addTargetDebug").addEventListener("click", async () => {
  const tab = lastDebug?.tab;
  const pattern = patternFromUrl(tab?.url);
  if (!tab || tab.id == null || !pattern) {
    setDebugMsg("当前页不是 http(s) 页面", true);
    return;
  }

  setDebugMsg("请求权限…");
  let granted = false;
  try {
    // 必须在用户手势里直接调用
    granted = await chrome.permissions.request({ origins: [pattern] });
  } catch (e) {
    setDebugMsg("请求权限失败：" + e.message, true);
    return;
  }
  if (!granted) {
    setDebugMsg("未授权，内容脚本不会注入", true);
    return;
  }

  try {
    const res = await bg({ type: "ADD_TARGET", pattern, tabId: tab.id });
    setDebugMsg(
      `已加入目标：${pattern}（共 ${(res?.targetPatterns || []).length} 条规则）`
    );
    await refreshTabList();
    await refreshDebug();
    await refreshLogs();
  } catch (e) {
    setDebugMsg("加入失败：" + e.message, true);
  }
});

$("scanDebug").addEventListener("click", () =>
  runDebugAction(async (tabId) => {
    const res = await bg({ type: "SCAN_NOW", tabId, scanOnly: true });
    if (!res?.found) throw new Error(res?.error || "当前没有弹窗");
  }, "扫描完成（未触发答题）")
);

$("answerDebug").addEventListener("click", () =>
  runDebugAction(async (tabId) => {
    if (!lastDebug?.isTarget) {
      throw new Error("当前页不是目标页面，先「将选中页加入目标」");
    }
    const res = await bg({ type: "SCAN_NOW", tabId });
    if (!res?.found) throw new Error(res?.error || "当前没有弹窗");
  }, "已触发完整作答流程，看页面或日志")
);

$("pauseDebug").addEventListener("click", () =>
  runDebugAction(async (tabId) => {
    await bg({ type: "TOGGLE_PAUSE", tabId });
  }, "已切换本页暂停状态")
);

$("injectDebug").addEventListener("click", () =>
  runDebugAction(async (tabId) => {
    const res = await bg({ type: "ENSURE_CONTENT", tabId });
    if (!res?.ok) throw new Error("注入失败：页面未授权或已关闭");
  }, "内容脚本已注入")
);

$("attachDebug").addEventListener("click", () =>
  runDebugAction(async (tabId) => {
    await bg({ type: "ATTACH_DEBUGGER", tabId });
  }, "调试器已连接")
);

$("detachDebug").addEventListener("click", () =>
  runDebugAction(async (tabId) => {
    await bg({ type: "DETACH_DEBUGGER", tabId });
  }, "调试器已断开")
);

$("highlightDebug").addEventListener("click", () =>
  runDebugAction(async (tabId) => {
    const res = await bg({ type: "HIGHLIGHT", tabId });
    if (!res?.ok) throw new Error("当前没有可见弹窗");
  }, "已高亮弹窗 3 秒")
);

$("probeNext").addEventListener("click", async () => {
  if (!debugTabId) {
    setDebugMsg("先选择一个页面", true);
    return;
  }
  setDebugMsg("探测中…");
  try {
    const r = await bg({ type: "PROBE_NEXT", tabId: debugTabId });
    if (!r?.found) {
      setDebugMsg("没有找到下一集按钮；可在设置里填 CSS 选择器", true);
      return;
    }
    const rect = r.rect
      ? `${Math.round(r.rect.x)},${Math.round(r.rect.y)} ${Math.round(
          r.rect.w
        )}x${Math.round(r.rect.h)}`
      : "无 rect";
    setDebugMsg(
      `下一集按钮：${r.text || "(无文本)"}${
        r.fromSelector ? "（来自选择器）" : ""
      } · ${rect}${r.covered ? ` · ⚠ 中心被 ${r.hitTop || "其他元素"} 覆盖` : ""}`
    );
  } catch (e) {
    setDebugMsg("探测失败：" + e.message, true);
  }
});

$("copyDebug").addEventListener("click", async () => {
  const text = lastDebugText || $("debugState").textContent;
  try {
    await navigator.clipboard.writeText(text);
    setDebugMsg("状态 JSON 已复制");
  } catch (e) {
    setDebugMsg("复制失败：" + e.message, true);
  }
});

$("clearLogs").addEventListener("click", async () => {
  await bg({ type: "CLEAR_LOGS" });
  await refreshLogs();
  setDebugMsg("日志已清空");
});

load().catch((e) => setMsg("读取设置失败：" + e.message, true));
