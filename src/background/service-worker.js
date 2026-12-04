import { getSettings } from "./settings.js";
import {
  handleCandidate,
  isBusy,
  cleanup,
  resetPointer,
  isPausedTab,
  setPausedTab,
  getPauseReason,
  getPointer,
} from "./orchestrator.js";
import { addLog, getLogs, clearLogs } from "./log.js";
import { scanTab, ensureContent, sendToTab } from "./content-client.js";
import { detach, forget, attach, isAttached, send, captureScreenshot } from "./cdp.js";
import { testConnection, solveCaptcha, ensureVisionCapability, solveExam } from "./llm.js";
import { sleep } from "../shared/util.js";
import {
  matchTarget,
  normalizePattern,
  originPatternOf,
  patternFromUrl,
  schemeVariants,
} from "../shared/targets.js";

const CONTENT_SCRIPT_ID = "tq-content";
const NEXT_TTL_MS = 2 * 60 * 1000;
const nextHandled = new Map(); // tabId -> { key, at }
const captchaTabs = new Set();
const examRuns = new Map(); // tabId -> run state

/** 工具栏状态：关闭时显示「关」，开启时不加全局角标（避免覆盖单页暂停的 !） */
let actionStateQueue = Promise.resolve();

function updateActionState() {
  const run = actionStateQueue.then(async () => {
    try {
      const s = await getSettings();
      await chrome.action.setBadgeBackgroundColor({
        color: s.enabled ? "#0f766e" : "#64748b",
      });
      await chrome.action.setBadgeText({ text: s.enabled ? "" : "关" });
      await chrome.action.setTitle({
        title: s.enabled
          ? "弹题自动答题：已开启（后台运行）"
          : "弹题自动答题：已关闭",
      });
    } catch {
      // ignore
    }
  });
  actionStateQueue = run.catch(() => {});
  return run;
}

async function setupAlarm(force = false) {
  try {
    const settings = await getSettings();
    const minutes = Math.max(
      1,
      Math.round((settings.scanIntervalSec || 120) / 60)
    );
    const existing = await chrome.alarms.get("scan");
    if (
      !force &&
      settings.enabled &&
      existing &&
      Math.round(existing.periodInMinutes) === minutes
    ) {
      return; // SW 每次唤醒都调 setupAlarm，这里避免把 2 分钟计时器反复重置
    }
    await chrome.alarms.clear("scan");
    if (settings.enabled) {
      chrome.alarms.create("scan", { periodInMinutes: minutes });
    }
  } catch (e) {
    console.warn("[tq] setupAlarm failed", e);
  }
}

/** 只保留已经拿到 host 权限的目标规则（*:// 拆成 http/https 分别判断） */
async function grantedPatterns(patterns) {
  const out = [];
  for (const raw of Array.isArray(patterns) ? patterns : []) {
    for (const p of schemeVariants(raw)) {
      const origin = originPatternOf(p);
      if (!origin) continue;
      try {
        let ok = await chrome.permissions.contains({ origins: [origin] });
        if (!ok) ok = await chrome.permissions.contains({ origins: [p] });
        if (ok && !out.includes(p)) out.push(p);
      } catch {
        // ignore
      }
    }
  }
  return out;
}

/**
 * 根据设置动态注册内容脚本。
 * Chrome 的 content_scripts 是静态清单，无法在设置页改；
 * 这里用 scripting.registerContentScripts 让目标页面可自定义。
 */
async function doSyncContentScripts() {
  const settings = await getSettings();
  const granted = await grantedPatterns(settings.targetPatterns);

  let existing = [];
  try {
    existing = await chrome.scripting.getRegisteredContentScripts({
      ids: [CONTENT_SCRIPT_ID],
    });
  } catch {
    existing = [];
  }

  if (!granted.length) {
    if (existing.length) {
      try {
        await chrome.scripting.unregisterContentScripts({
          ids: [CONTENT_SCRIPT_ID],
        });
      } catch {
        // ignore
      }
    }
    return { granted: [], registered: false };
  }

  const script = {
    id: CONTENT_SCRIPT_ID,
    matches: granted,
    js: ["src/content/content.js"],
    runAt: "document_idle",
    allFrames: false,
    persistAcrossSessions: true,
  };

  try {
    if (existing.length) {
      await chrome.scripting.updateContentScripts([script]);
    } else {
      await chrome.scripting.registerContentScripts([script]);
    }
    return { granted, registered: true };
  } catch (e) {
    // 某些 Chrome 版本对 update 的字段更严格：退回 unregister + register
    try {
      if (existing.length) {
        try {
          await chrome.scripting.unregisterContentScripts({
            ids: [CONTENT_SCRIPT_ID],
          });
        } catch {
          // 注册可能已被别的路径清掉，继续 register 即可
        }
      }
      await chrome.scripting.registerContentScripts([script]);
      return { granted, registered: true };
    } catch (e2) {
      await addLog({
        level: "error",
        note: "注册内容脚本失败：" + e2.message,
      });
      return { granted, registered: false, error: e2.message };
    }
  }
}

let syncQueue = Promise.resolve();

/** 串行化，避免 onInstalled / 权限变化 / 设置变化并发注册同一个 ID */
function syncContentScripts() {
  const run = syncQueue.then(() => doSyncContentScripts());
  syncQueue = run.catch(() => {});
  return run;
}

/** 给已经打开的、匹配目标规则的页面补注入 content script */
async function injectOpenTargets() {  const settings = await getSettings();
  const granted = await grantedPatterns(settings.targetPatterns);
  if (!granted.length) return 0;

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: granted });
  } catch {
    return 0;
  }

  let injected = 0;
  for (const tab of tabs) {
    if (tab.id == null) continue;
    try {
      if (await ensureContent(tab.id)) injected += 1;
    } catch {
      // ignore
    }
  }
  return injected;
}

async function hasHostPermission(url) {
  const pattern = patternFromUrl(url);
  if (!pattern) return false;
  try {
    return await chrome.permissions.contains({ origins: [pattern] });
  } catch {
    return false;
  }
}

/** 视频播完后，在目标页上找“下一集”按钮并走 CDP 拟人点击 */
async function revealPlayerControls(tabId) {
  let prep;
  try {
    prep = await sendToTab(tabId, { type: "PREPARE", target: "video" });
  } catch {
    return false;
  }
  if (!prep?.rect || !prep.viewport) return false;

  const { rect, viewport } = prep;
  const clampX = (x) => Math.min(Math.max(1, x), Math.max(1, viewport.w - 2));
  const clampY = (y) => Math.min(Math.max(1, y), Math.max(1, viewport.h - 2));
  const x = clampX(rect.x + rect.w / 2);
  const y = clampY(rect.y + rect.h * 0.7);
  const bx = clampX(rect.x + rect.w / 2);
  const by = clampY(rect.y + rect.h - 24);

  try {
    await attach(tabId);
    // 先在视频上移动，再移到控制条底部，触发“鼠标移入才显示”的播放器控件
    await send(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      button: "none",
      buttons: 0,
    });
    await sleep(350);
    await send(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: bx,
      y: by,
      button: "none",
      buttons: 0,
    });
    await sleep(300);
    const pointer = getPointer(tabId);
    pointer.pos = { x: bx, y: by };
    return true;
  } catch {
    return false;
  }
}

async function handlePlayVideo(tabId, msg) {
  if (tabId == null) return { ok: false, error: "没有标签页" };
  const settings = await getSettings();
  if (!settings.enabled || !settings.autoResumeVideo) {
    return { ok: false, found: false, error: "自动恢复视频已关闭" };
  }
  if (await isPausedTab(tabId)) {
    return { ok: false, found: false, error: "本页已暂停" };
  }
  if (captchaTabs.has(tabId)) {
    return { ok: false, found: false, error: "安全验证进行中" };
  }
  let prep;
  try {
    prep = await sendToTab(tabId, { type: "PREPARE", target: "play" });
  } catch {
    return { ok: false, found: false, error: "content script 不可达" };
  }
  if (!prep?.rect || !prep.viewport) {
    return { ok: false, found: false, error: "没有可见的播放按钮" };
  }
  try {
    await attach(tabId);
    await getPointer(tabId).click(tabId, prep.rect, prep.viewport, {
      center: true,
    });
  } catch (e) {
    return { ok: false, found: true, error: "点击播放按钮失败：" + e.message };
  }
  await addLog({
    level: "info",
    tabId,
    type: "video",
    note: "点击播放按钮" + (msg?.reason ? `（${String(msg.reason).slice(0, 80)}）` : ""),
    nextCovered: prep.covered === true,
    nextHitTop: prep.hitTop || "",
  });
  return { ok: true, found: true };
}

async function scanExam(tabId) {
  const res = await sendToTab(tabId, { type: "EXAM_SCAN" });
  return res?.state || null;
}

function nodeClass(node) {
  const attrs = node?.attributes || [];
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    if (attrs[i] === "class") return attrs[i + 1] || "";
  }
  return "";
}

function hasNodeClass(node, name) {
  return nodeClass(node).split(/\s+/).includes(name);
}

function findDescendantByClass(node, name, out = []) {
  if (!node) return out;
  if (hasNodeClass(node, name)) {
    out.push(node);
    return out;
  }
  for (const child of node.children || []) {
    findDescendantByClass(child, name, out);
  }
  for (const shadow of node.shadowRoots || []) {
    findDescendantByClass(shadow, name, out);
  }
  return out;
}

function textFromDomNode(node, parts = []) {
  if (!node) return parts;
  if (node.nodeType === 3 && node.nodeValue) parts.push(node.nodeValue);
  for (const child of node.children || []) textFromDomNode(child, parts);
  for (const shadow of node.shadowRoots || []) textFromDomNode(shadow, parts);
  return parts;
}

function cleanStemText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/^\s*\d+[.、]?\s*/, "")
    .replace(/【[^】]*】/g, "")
    .replace(/[（(]\s*\d+\s*分\s*[）)]/g, "")
    .trim()
    .slice(0, 1500);
}

/**
 * 题干可能放在 closed shadow root 里，普通 textContent 读不到。
 * 先用 DOM.querySelectorAll + describeNode(pierce) 取；失败再遍历整棵 DOM。
 */
async function getClosedShadowStem(tabId, index) {
  // 新标签页答题页之前没有点过选项，debugger 还没 attach；
  // DOM domain 必须先 attach，否则 closed shadow root 永远读不到。
  try {
    await attach(tabId);
  } catch {
    // 如果已被别的调试器占用，继续尝试，send 会给出具体错误
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await send(tabId, "DOM.enable");
      const doc = await send(tabId, "DOM.getDocument", {
        depth: 0,
        pierce: true,
      });
      const rootId = doc?.root?.nodeId;
      if (!rootId) throw new Error("没有 DOM root");

      const found = await send(tabId, "DOM.querySelectorAll", {
        nodeId: rootId,
        selector: ".examPaper_subject .subject_describe",
      });
      const nodeIds = found?.nodeIds || [];
      const nodeId = nodeIds[index] ?? nodeIds[0];
      if (nodeId) {
        const described = await send(tabId, "DOM.describeNode", {
          nodeId,
          depth: -1,
          pierce: true,
        });
        const text = cleanStemText(
          textFromDomNode(described?.node).join(" ")
        );
        if (text) return text;
      }

      // 题干节点本身有时不是实测 shadow host，退到 subject_stem 整体文本
      const stems = await send(tabId, "DOM.querySelectorAll", {
        nodeId: rootId,
        selector: ".examPaper_subject .subject_stem",
      });
      const stemIds = stems?.nodeIds || [];
      const stemId = stemIds[index] ?? stemIds[0];
      if (stemId) {
        const described = await send(tabId, "DOM.describeNode", {
          nodeId: stemId,
          depth: -1,
          pierce: true,
        });
        const text = cleanStemText(
          textFromDomNode(described?.node).join(" ")
        );
        if (text) return text;
      }
    } catch {
      // retry after DOM settles
    }
    await sleep(350);
  }

  // 最后再用整棵带 pierce 的 DOM 树兜底
  try {
    const doc = await send(tabId, "DOM.getDocument", {
      depth: -1,
      pierce: true,
    });
    const subjects = findDescendantByClass(doc?.root, "examPaper_subject");
    const subject = subjects[index] || subjects[0];
    if (subject) {
      const describes = findDescendantByClass(subject, "subject_describe");
      if (describes.length) {
        const text = cleanStemText(textFromDomNode(describes[0]).join(" "));
        if (text) return text;
      }
      const stems = findDescendantByClass(subject, "subject_stem");
      if (stems.length) {
        return cleanStemText(textFromDomNode(stems[0]).join(" "));
      }
    }
  } catch {
    // ignore
  }
  return "";
}

/**
 * 极端兜底：DOM domain 没有拿到 closed shadow 文本时，
 * Chrome 的无障碍树通常仍会包含这段可见文字。
 */
async function getAxStem(tabId, paper) {
  try {
    await attach(tabId);
    const tree = await send(tabId, "Accessibility.getFullAXTree");
    const texts = [];
    for (const node of tree?.nodes || []) {
      if (node.ignored) continue;
      const role = node.role?.value || "";
      const name = String(node.name?.value || "").trim();
      if (!name || name.length > 300) continue;
      // InlineTextBox 是 StaticText 的重复文本
      if (role === "InlineTextBox") continue;
      texts.push(name);
    }
    const seen = new Set();
    const unique = [];
    for (const t of texts) {
      if (seen.has(t)) continue;
      seen.add(t);
      unique.push(t);
    }
    const optionTexts = (paper.options || [])
      .map((o) => String(o.text || "").trim())
      .filter(Boolean);
    const title = String(paper.title || "").trim();
    const isSkip = (t) => {
      if (!t || t.length < 4) return true;
      if (/^\d+$/.test(t)) return true;
      if (/^\d+(\.\d+)?分$/.test(t)) return true;
      if (/^【(?:单选|多选|判断)题】/.test(t)) return true;
      if (
        /^(名称|成绩类型|截止时间|题目数|总分数|说明|提示|第\s*\d+\s*部分|总题数|剩余时间|完成率|上一题|下一题|提交作业|提交试卷|暂存作业|在线学堂|Copyright)/.test(
          t
        )
      )
        return true;
      if (
        /答题后请|提交之后不可|选择题选项顺序|见面课|请依据|请注意|随机排列|无法申请重做|避免答题记录丢失/.test(
          t
        )
      )
        return true;
      if (t === title) return true;
      if (optionTexts.some((o) => o === t || (o.length > 6 && t.includes(o)))) {
        return true;
      }
      if (/^[A-F][.、:：]/.test(t)) return true;
      return false;
    };
    const candidates = unique.filter((t) => !isSkip(t));
    if (!candidates.length) return "";
    candidates.sort((a, b) => {
      const score = (t) => {
        let s = Math.min(t.length, 120);
        if (/[：:？?]/.test(t)) s += 30;
        if (/[。.]$/.test(t)) s += 5;
        if (/世界|我国|中国|主要|属于|以下|关于|正确|错误|特点|原因|影响/.test(t))
          s += 15;
        return s;
      };
      return score(b) - score(a);
    });
    return cleanStemText([candidates[0]].join(" "));
  } catch {
    return "";
  }
}

async function clickExamTarget(tabId, target, extra = {}) {
  let prep;
  try {
    prep = await sendToTab(tabId, { type: "PREPARE", target, ...extra });
  } catch {
    return { ok: false, error: "content script 不可达" };
  }
  if (!prep?.rect || !prep.viewport) {
    return { ok: false, error: `未找到可点击元素：${target}` };
  }
  await attach(tabId);
  await getPointer(tabId).click(tabId, prep.rect, prep.viewport, {
    center: true,
  });
  return { ok: true, text: prep.text || "" };
}

async function waitExamCaptcha(tabId) {
  for (let i = 0; i < 80; i++) {
    if (await isPausedTab(tabId)) return false;
    let state = null;
    try {
      const scanned = await sendToTab(tabId, { type: "YIDUN_SCAN" });
      state = scanned?.state || null;
    } catch {
      return false;
    }
    if (!state?.found) return true;
    if (!captchaTabs.has(tabId)) {
      await addLog({
        level: "info",
        tabId,
        type: "captcha",
        note: "答题过程中出现安全验证，暂停答题并识别",
      }).catch(() => {});
      await handleYidun(tabId, state).catch(() => {});
    } else {
      await sleep(1200);
    }
  }
  return false;
}

async function answerExamPaper(tabId, run, settings) {
  const initial = await scanExam(tabId);
  if (!initial) return false;
  if (initial.kind === "result") {
    run.lastSubmitOk = true;
    return true;
  }
  if (initial.kind !== "paper") return false;
  run.lastSubmitOk = false;
  const total = initial.total || 1;
  let current = initial.index || 0;

  for (let guard = 0; guard < total + 4; guard++) {
    if (!(await waitExamCaptcha(tabId))) {
      throw new Error("安全验证未通过，答题暂停");
    }
    let paper = await scanExam(tabId);
    if (!paper) throw new Error("考试页面消失");
    if (paper.kind === "list") return true;
    if (paper.kind !== "paper") {
      await sleep(700);
      continue;
    }
    if (Array.isArray(paper.dialogButtons) && paper.dialogButtons.length) {
      const ok = await clickExamTarget(tabId, "examConfirm");
      if (ok.ok) await sleep(900);
      continue;
    }

    if (!paper.stem) {
      paper.stem = await getClosedShadowStem(tabId, paper.index || 0);
      if (paper.stem) {
        await addLog({
          level: "info",
          tabId,
          type: "exam",
          note: `已从 closed shadow root 读取第 ${paper.number || current + 1} 题题干`,
        });
      }
    }

    if (!paper.stem) {
      paper.stem = await getAxStem(tabId, paper);
      if (paper.stem) {
        await addLog({
          level: "info",
          tabId,
          type: "exam",
          note: `已从无障碍树读取第 ${paper.number || current + 1} 题题干`,
        });
      }
    }

    if (!paper.stem) {
      await addLog({
        level: "warn",
        tabId,
        type: "exam",
        note: `第 ${paper.number || current + 1} 题未抽取到题干，只能根据选项作答`,
      });
    }

    const plan = await solveExam(paper, settings);
    await addLog({
      level: "plan",
      tabId,
      type: "exam",
      q: String(paper.stem || "").slice(0, 120),
      order: plan.answers.join(""),
      confidence: plan.confidence,
      reason: plan.reason,
      note: `作业/考试第 ${paper.number || current + 1} 题，开始选择`,
    });

    let selected = new Set(
      paper.options.filter((o) => o.selected).map((o) => o.letter)
    );
    if (!(await waitExamCaptcha(tabId))) {
      throw new Error("答题前安全验证未通过");
    }
    for (const letter of plan.answers) {
      if (selected.has(letter)) continue;
      const clicked = await clickExamTarget(tabId, "examOption", { letter });
      if (!clicked.ok) {
        throw new Error(`点击选项 ${letter} 失败：${clicked.error || ""}`);
      }
      await addLog({
        level: "info",
        tabId,
        type: "exam",
        note: `已点击选项 ${letter}`,
      });
      await sleep(250);
      selected.add(letter);
    }

    const after = await scanExam(tabId);
    if (after?.kind === "paper") {
      const chosen = new Set(
        after.options.filter((o) => o.selected).map((o) => o.letter)
      );
      if (!plan.answers.every((l) => chosen.has(l))) {
        // 再补一次，仍然失败就停下，避免在错误答案上提交
        const missing = plan.answers.filter((l) => !chosen.has(l));
        await addLog({
          level: "warn",
          tabId,
          type: "exam",
          note: `选项 ${missing.join("/")} 点击后未确认选中，补点一次`,
        });
        for (const letter of missing) {
          await clickExamTarget(tabId, "examOption", { letter });
          await sleep(300);
        }
        const finalState = await scanExam(tabId);
        const finalChosen = new Set(
          (finalState?.options || [])
            .filter((o) => o.selected)
            .map((o) => o.letter)
        );
        if (!plan.answers.every((l) => finalChosen.has(l))) {
          throw new Error(
            `选项 ${plan.answers.join("/")} 点击后仍未选中，停止避免空白提交`
          );
        }
      }
    }

    const last = (paper.index || 0) >= total - 1 || !paper.next;
    if (last) {
      if (!(await waitExamCaptcha(tabId))) {
        throw new Error("提交前安全验证未通过");
      }
      const submitted = await clickExamTarget(tabId, "examSubmit");
      if (!submitted.ok) throw new Error("找不到提交试卷按钮");
      await addLog({
        level: "info",
        tabId,
        type: "exam",
        note: "已点击提交作业，等待确认弹窗",
      });

      // 提交后可能是确认框，也可能直接进入成绩页；不能把顶部“提交作业”再点一次
      let afterSubmit = null;
      for (let wait = 0; wait < 8; wait++) {
        await sleep(900);
        if (!(await waitExamCaptcha(tabId))) {
          throw new Error("提交确认过程中安全验证未通过");
        }
        afterSubmit = await scanExam(tabId);
        if (afterSubmit?.kind === "result" || afterSubmit?.kind === "list") {
          break;
        }
        if (afterSubmit?.dialogButtons?.length) {
          const confirmed = await clickExamTarget(tabId, "examConfirm");
          if (confirmed.ok) {
            run.lastSubmitOk = true;
            await addLog({
              level: "info",
              tabId,
              type: "exam",
              note: "已点击提交确认",
            });
            await sleep(1200);
          }
        }
      }
      if (afterSubmit?.kind === "result") {
        run.lastSubmitOk = true;
        await addLog({
          level: "ok",
          tabId,
          type: "exam",
          note: `提交成功，进入成绩页${afterSubmit.score ? `（${afterSubmit.score}）` : ""}`,
        });
      } else if (afterSubmit?.kind === "list") {
        run.lastSubmitOk = true;
        await addLog({
          level: "ok",
          tabId,
          type: "exam",
          note: "提交成功，已返回作业目录",
        });
      } else if (afterSubmit?.kind === "paper") {
        await addLog({
          level: "warn",
          tabId,
          type: "exam",
          note: "提交后仍停留在试卷页，可能未确认成功",
        });
      }
      return true;
    }

    const beforeIndex = paper.index || 0;
    if (!(await waitExamCaptcha(tabId))) {
      throw new Error("下一题前安全验证未通过");
    }
    const next = await clickExamTarget(tabId, "examNext");
    if (!next.ok) throw new Error("找不到下一题按钮");
    await sleep(900);
    let nextPaper = await scanExam(tabId);
    if (nextPaper?.kind === "paper" && (nextPaper.index || 0) === beforeIndex) {
      await clickExamTarget(tabId, "examNext");
      await sleep(900);
      nextPaper = await scanExam(tabId);
    }
    if (!nextPaper || nextPaper.kind !== "paper") {
      // 可能是最后一题直接进入提交/结果页
      return true;
    }
    current = nextPaper.index || current + 1;
  }
  throw new Error("题目数量超过预期，停止答题");
}

async function findExamListTab(preferredTabId) {
  let tabs = [];
  try {
    const preferred = await chrome.tabs.get(preferredTabId);
    tabs = await chrome.tabs.query({ windowId: preferred.windowId });
  } catch {
    tabs = await chrome.tabs.query({});
  }
  try {
    const all = await chrome.tabs.query({});
    const seen = new Set(tabs.map((t) => t.id));
    for (const t of all) if (!seen.has(t.id)) tabs.push(t);
  } catch {
    // ignore
  }
  const activeIds = new Set();
  try {
    const active = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true,
    });
    for (const t of active) if (t.id != null) activeIds.add(t.id);
  } catch {
    // ignore
  }
  tabs.sort((a, b) => {
    const score = (t) =>
      (t.id === preferredTabId ? 4 : 0) +
      (activeIds.has(t.id) ? 2 : 0) +
      (t.active ? 1 : 0);
    return score(b) - score(a);
  });
  for (const t of tabs) {
    if (t.id == null || !/onlineexamh5/i.test(t.url || "")) continue;
    try {
      if (!(await ensureContent(t.id))) continue;
      const state = await scanExam(t.id);
      if (state?.kind === "list") return t;
    } catch {
      // ignore
    }
  }
  return null;
}

async function findExamPaperTab(preferredTabId) {
  let tabs = [];
  try {
    const preferred = await chrome.tabs.get(preferredTabId);
    tabs = await chrome.tabs.query({ windowId: preferred.windowId });
  } catch {
    tabs = await chrome.tabs.query({});
  }
  // 如果入口打开了新窗口，同窗口查询不到，再补一次全量查询
  try {
    const all = await chrome.tabs.query({});
    const seen = new Set(tabs.map((t) => t.id));
    for (const t of all) if (!seen.has(t.id)) tabs.push(t);
  } catch {
    // ignore
  }
  // 当前页、当前窗口的活动页优先，其次是同窗口其他页
  const activeIds = new Set();
  try {
    const active = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true,
    });
    for (const t of active) if (t.id != null) activeIds.add(t.id);
  } catch {
    // ignore
  }
  tabs.sort((a, b) => {
    const score = (t) =>
      (t.id === preferredTabId ? 4 : 0) +
      (activeIds.has(t.id) ? 2 : 0) +
      (t.active ? 1 : 0);
    return score(b) - score(a);
  });
  for (const t of tabs) {
    if (t.id == null || !/onlineexamh5/i.test(t.url || "")) continue;
    try {
      if (!(await ensureContent(t.id))) continue;
      const state = await scanExam(t.id);
      if (state?.kind === "paper") return t;
    } catch {
      // ignore
    }
  }
  return null;
}

async function focusListTab(listTabId, listUrl) {
  try {
    await chrome.tabs.update(listTabId, { url: listUrl, active: true });
    await chrome.tabs.reload(listTabId);
    const tab = await chrome.tabs.get(listTabId);
    if (tab.windowId != null) {
      await chrome.windows
        .update(tab.windowId, { focused: true })
        .catch(() => {});
    }
    return listTabId;
  } catch {
    return null;
  }
}

/**
 * 提交成功/成绩页后关闭当前答题标签页，回到之前打开的目录标签页。
 * 如果入口本来就是同页跳转（没有独立目录页），先新建一个目录页再关掉当前页。
 */
async function closeExamTabAndReturn(examTabId, run) {
  const listUrl = run.listUrl;
  let listTabId = run.listTabId;

  if (listTabId && listTabId !== examTabId) {
    try {
      await chrome.tabs.get(listTabId);
      try {
        await chrome.tabs.remove(examTabId);
      } catch {
        // 页面可能已经自己关闭
      }
      const focused = await focusListTab(listTabId, listUrl);
      if (focused) return focused;
    } catch {
      // 目录标签页已经不在了，走新建流程
    }
  }

  try {
    const created = await chrome.tabs.create({ url: listUrl, active: true });
    try {
      await chrome.tabs.remove(examTabId);
    } catch {
      // ignore
    }
    if (created.id != null) run.listTabId = created.id;
    return created.id ?? examTabId;
  } catch {
    // 最后兜底：至少把当前页导航回目录，不能丢流程
    try {
      await chrome.tabs.update(examTabId, { url: listUrl, active: true });
    } catch {
      // ignore
    }
    return examTabId;
  }
}

async function runExam(tabId, run) {
  let activeTabId = tabId;
  let step = 0;
  try {
    while (run.active && step++ < 80) {
      const state = await scanExam(activeTabId);
      if (!state) {
        await sleep(1000);
        continue;
      }
      if (state.kind === "list") {
        const entries = state.entries || [];
        run.entries = entries;
        for (const e of entries) {
          if (!run.entriesSeen.has(e.title)) {
            run.entriesSeen.add(e.title);
            await addLog({
              level: "info",
              tabId: activeTabId,
              type: "exam",
              note: `发现答题入口：${e.title || "(无标题)"} [${e.status || "无按钮"}]`,
            });
          }
        }
        const nextEntry = entries.find(
          (e) => e.canStart && !run.done.has(e.title || `#${e.index}`)
        );
        if (!nextEntry) {
          await addLog({
            level: "ok",
            tabId: activeTabId,
            type: "exam",
            note: `作业/考试处理完成：已处理 ${run.done.size} 个入口`,
          });
          run.active = false;
          break;
        }
        const key = nextEntry.title || `#${nextEntry.index}`;
        run.lastSubmitOk = false;
        await addLog({
          level: "info",
          tabId: activeTabId,
          type: "exam",
          note: `进入答题入口：${nextEntry.title || key}`,
        });
        const clicked = await clickExamTarget(activeTabId, "examEntry", {
          index: nextEntry.index,
        });
        if (!clicked.ok) {
          run.done.add(key);
          await addLog({
            level: "warn",
            tabId: activeTabId,
            type: "exam",
            note: `入口点击失败，跳过：${nextEntry.title || key}`,
          });
          continue;
        }

        // 有的入口会在新标签页打开答题页；等待并优先找真正显示试卷的标签页。
        let paper = null;
        for (let wait = 0; wait < 8; wait++) {
          await sleep(1000);
          const current = await scanExam(activeTabId);
          if (current?.kind === "paper") {
            paper = current;
            break;
          }
          const found = await findExamPaperTab(activeTabId);
          if (found?.id != null) {
            activeTabId = found.id;
            run.tabId = activeTabId;
            examRuns.set(activeTabId, run);
            paper = await scanExam(activeTabId);
            break;
          }
          if (current?.kind === "list" && wait < 7) continue;
        }

        if (paper?.kind === "paper") {
          await answerExamPaper(activeTabId, run, await getSettings());
          run.done.add(key);
          await addLog({
            level: "ok",
            tabId: activeTabId,
            type: "exam",
            note: `已完成并提交：${nextEntry.title || key}`,
          });
        } else {
          run.done.add(key);
          await addLog({
            level: "warn",
            tabId: activeTabId,
            type: "exam",
            note: `点击后未进入答题页，跳过：${nextEntry.title || key}`,
          });
        }
        if (run.lastSubmitOk) {
          await addLog({
            level: "info",
            tabId: activeTabId,
            type: "exam",
            note: "关闭当前答题标签页，切回之前的作业目录",
          });
          activeTabId = await closeExamTabAndReturn(activeTabId, run);
          run.tabId = activeTabId;
          examRuns.set(activeTabId, run);
          run.lastSubmitOk = false;
          await sleep(3000);
          continue;
        }
        await chrome.tabs.update(activeTabId, { url: run.listUrl });
        await sleep(2800);
        continue;
      }
      if (state.kind === "paper") {
        await answerExamPaper(activeTabId, run, await getSettings());
        if (run.lastSubmitOk) {
          await addLog({
            level: "info",
            tabId: activeTabId,
            type: "exam",
            note: "提交成功，关闭当前答题标签页，切回作业目录",
          });
          activeTabId = await closeExamTabAndReturn(activeTabId, run);
          run.tabId = activeTabId;
          examRuns.set(activeTabId, run);
          run.lastSubmitOk = false;
          await sleep(3000);
          continue;
        }
        await chrome.tabs.update(activeTabId, { url: run.listUrl });
        await sleep(2800);
        continue;
      }
      if (state.kind === "result") {
        await addLog({
          level: "info",
          tabId: activeTabId,
          type: "exam",
          note: "已到成绩页，关闭当前标签页并回作业目录",
        });
        run.lastSubmitOk = true;
        activeTabId = await closeExamTabAndReturn(activeTabId, run);
        run.tabId = activeTabId;
        examRuns.set(activeTabId, run);
        run.lastSubmitOk = false;
        await sleep(3000);
        continue;
      }
      if (state.dialogButtons?.length) {
        await clickExamTarget(activeTabId, "examConfirm");
        await sleep(800);
        continue;
      }
      await sleep(1000);
    }
  } catch (e) {
    await addLog({
      level: "error",
      tabId: activeTabId,
      type: "exam",
      note: "作业/考试自动答题失败：" + e.message,
    }).catch(() => {});
    await setPausedTab(activeTabId, true, "作业/考试自动答题失败").catch(
      () => {}
    );
  } finally {
    run.active = false;
    examRuns.delete(tabId);
    if (activeTabId !== tabId) examRuns.delete(activeTabId);
  }
}

async function startExam(tabId) {
  if (tabId == null) return { ok: false, error: "没有标签页" };
  if (examRuns.has(tabId)) return { ok: false, error: "本页已在批量答题" };
  const settings = await getSettings();
  if (!settings.enabled) return { ok: false, error: "自动答题已关闭" };
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, error: "标签页已关闭" };
  }
  if (!matchTarget(tab.url, settings.targetPatterns)) {
    return { ok: false, error: "当前页不在目标页面列表" };
  }
  if (!(await hasHostPermission(tab.url))) {
    return { ok: false, error: "当前页没有访问权限" };
  }
  if (await isPausedTab(tabId)) {
    return { ok: false, error: "本页已暂停，请先恢复" };
  }
  if (!(await ensureContent(tabId))) {
    return { ok: false, error: "content script 未注入" };
  }
  const state = await scanExam(tabId);
  if (!state) return { ok: false, error: "当前页没有识别到作业/考试内容" };

  let entries = [];
  let listTab = null;
  let startPaper = false;

  if (state.kind === "list") {
    entries = state.entries || [];
  } else if (state.kind === "paper") {
    // 允许直接在答题页点“开始批量刷作业/考试”
    startPaper = true;
    listTab = await findExamListTab(tabId);
    entries = [];
  } else if (state.kind === "result") {
    return { ok: false, error: "当前页是成绩页，请回到作业目录后再开始" };
  } else {
    return { ok: false, error: "当前页不是作业/考试列表或答题页" };
  }

  const listUrl = listTab?.url || tab.url;
  const listTabId = listTab?.id ?? tabId;
  await addLog({
    level: "info",
    tabId,
    type: "exam",
    note: startPaper
      ? `从当前答题页开始批量答题${listTab ? "，提交后会回到原目录标签页" : "，提交后会新建目录标签页"}`
      : `开始批量答题：记录到 ${entries.length} 个入口，可作答 ${entries.filter((e) => e.canStart).length} 个`,
  });
  const run = {
    active: true,
    listUrl,
    listTabId,
    entries,
    entriesSeen: new Set(),
    done: new Set(),
    lastSubmitOk: false,
  };
  examRuns.set(tabId, run);
  runExam(tabId, run).catch(() => {});
  return { ok: true, entries: entries.length, paper: startPaper };
}

async function finishYidun(tabId, ok, reason = "") {
  try {
    await sendToTab(tabId, { type: "YIDUN_DONE", ok, reason });
  } catch {
    // content 可能已经跳走
  }
}

function bufToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 在 Service Worker 里裁剪/标号，避免把整页截图发给内容脚本或被页面 CSP 拦。 */
async function annotateYidunImage(image, state) {
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap !== "function") {
    return null;
  }
  const blob = await (await fetch(image)).blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const viewport = state.viewport || { w: bitmap.width, h: bitmap.height };
    const scale = bitmap.width / Math.max(1, viewport.w);
    const m = state.modal;
    const sx = Math.max(0, Math.round(m.x * scale));
    const sy = Math.max(0, Math.round(m.y * scale));
    const cw = Math.min(
      bitmap.width - sx,
      Math.max(2, Math.round(m.w * scale))
    );
    const ch = Math.min(
      bitmap.height - sy,
      Math.max(2, Math.round(m.h * scale))
    );
    if (cw < 2 || ch < 2) return null;

    const canvas = new OffscreenCanvas(cw, ch);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bitmap, sx, sy, cw, ch, 0, 0, cw, ch);

    const badge = Math.max(18, Math.round(cw / 18));
    const line = Math.max(2, Math.round(cw / 220));
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `bold ${badge}px sans-serif`;
    for (const tile of state.tiles || []) {
      if (!tile?.rect) continue;
      const x = (tile.rect.x - m.x) * scale;
      const y = (tile.rect.y - m.y) * scale;
      const w = tile.rect.w * scale;
      const h = tile.rect.h * scale;
      ctx.strokeStyle = "rgba(255, 32, 32, 0.95)";
      ctx.lineWidth = line;
      ctx.strokeRect(
        Math.max(line / 2, x),
        Math.max(line / 2, y),
        Math.max(2, Math.min(w, cw - x)),
        Math.max(2, Math.min(h, ch - y))
      );
      const bx = Math.max(badge / 2 + 2, x + badge / 2 + 3);
      const by = Math.max(badge / 2 + 2, y + badge / 2 + 3);
      ctx.beginPath();
      ctx.arc(bx, by, badge / 2, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(230, 20, 20, 0.95)";
      ctx.fill();
      ctx.fillStyle = "#fff";
      ctx.fillText(String(tile.index), bx, by + 1);
    }

    const out = await canvas.convertToBlob({
      type: "image/jpeg",
      quality: 0.9,
    });
    const base64 = bufToBase64(await out.arrayBuffer());
    return "data:image/jpeg;base64," + base64;
  } finally {
    bitmap.close();
  }
}

/**
 * 网易易盾点选验证码：
 * 检测阶段先确认当前模型能不能看图，再截图、标注、交给同一个模型识别，
 * 最后用 CDP 真实鼠标点击目标图块。失败最多刷新重试 2 次。
 */
async function handleYidun(tabId, firstMsg) {
  if (tabId == null || captchaTabs.has(tabId)) return;
  captchaTabs.add(tabId);
  const settings = await getSettings();
  let succeeded = false;
  try {
    if (!settings.enabled || !settings.captchaAuto) {
      await finishYidun(tabId, true, "安全验证识别已关闭");
      return;
    }
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return;
    }
    if (!matchTarget(tab.url, settings.targetPatterns)) {
      await finishYidun(tabId, false, "当前页不是目标页面");
      return;
    }
    if (!(await hasHostPermission(tab.url))) {
      await finishYidun(tabId, false, "当前页没有访问权限");
      return;
    }
    if (await isPausedTab(tabId)) {
      await finishYidun(tabId, false, "本页已暂停");
      return;
    }

    // 检测/测试连接时检查当前模型是否支持图片
    const capability = await ensureVisionCapability(settings);
    if (!capability.ok) {
      await addLog({
        level: "error",
        tabId,
        type: "captcha",
        q: String(firstMsg?.prompt || "").slice(0, 100),
        note:
          "安全验证需要图片识别，但当前模型不支持图片输入：" +
          (capability.error || "未知原因") +
          "。请更换视觉模型或在设置页重新测试连接。",
      });
      await setPausedTab(tabId, true, "当前模型不支持图片输入");
      await finishYidun(tabId, false, capability.error || "模型不支持图片");
      return;
    }

    await attach(tabId);
    const pointer = getPointer(tabId);

    for (let attempt = 0; attempt < 3; attempt++) {
      const scanned = await sendToTab(tabId, { type: "YIDUN_SCAN" });
      const state = scanned?.state;
      if (!state?.found) {
        succeeded = true;
        break;
      }
      if (!Array.isArray(state.tiles) || state.tiles.length < 2) {
        throw new Error("没有找到可点击的验证码图块");
      }

      const screenshot = await captureScreenshot(tabId);
      let annotatedImage = null;
      try {
        annotatedImage = await annotateYidunImage(screenshot, state);
      } catch {
        annotatedImage = null;
      }
      if (!annotatedImage) {
        // OffscreenCanvas 不可用时，退回页面 canvas 标注
        const annotated = await sendToTab(tabId, {
          type: "YIDUN_ANNOTATE",
          image: screenshot,
          modal: state.modal,
          tiles: state.tiles,
          viewport: state.viewport,
        });
        annotatedImage = annotated?.image || null;
      }
      if (!annotatedImage) throw new Error("验证码截图标注失败");

      const plan = await solveCaptcha(
        state.prompt,
        annotatedImage,
        state.tiles.length,
        settings
      );
      await addLog({
        level: "plan",
        tabId,
        type: "captcha",
        q: state.prompt.slice(0, 100),
        order: plan.targets.join(","),
        confidence: plan.confidence,
        reason: plan.reason,
        note: attempt === 0 ? "视觉识别，开始点击" : `刷新后第 ${attempt + 1} 次识别`,
      });

      for (const targetIndex of plan.targets) {
        const tile = state.tiles.find((t) => t.index === targetIndex);
        if (!tile) continue;
        await pointer.click(tabId, tile.rect, state.viewport);
        await sleep(500);
      }

      await sleep(2500);
      const after = await sendToTab(tabId, { type: "YIDUN_SCAN" });
      if (!after?.state?.found) {
        succeeded = true;
        break;
      }
      if (attempt < 2) {
        const refresh = after.state.refresh || state.refresh;
        if (!refresh) break;
        await addLog({
          level: "warn",
          tabId,
          type: "captcha",
          note: "安全验证未通过，刷新后重试",
        });
        await pointer.click(tabId, refresh, after.state.viewport || state.viewport);
        await sleep(1500);
      }
    }

    if (succeeded) {
      await addLog({
        level: "ok",
        tabId,
        type: "captcha",
        note: "安全验证已通过",
      });
      await finishYidun(tabId, true);
    } else {
      await addLog({
        level: "error",
        tabId,
        type: "captcha",
        note: "安全验证未通过，已暂停本页，请手动完成",
      });
      await setPausedTab(tabId, true, "安全验证未通过");
      await finishYidun(tabId, false, "安全验证未通过");
    }
  } catch (e) {
    await addLog({
      level: "error",
      tabId,
      type: "captcha",
      note: "安全验证处理失败：" + e.message,
    }).catch(() => {});
    await setPausedTab(tabId, true, "安全验证处理失败").catch(() => {});
    await finishYidun(tabId, false, e.message);
  } finally {
    captchaTabs.delete(tabId);
  }
}

async function handleVideoEnded(tabId, msg) {
  if (tabId == null) return { ok: false, retry: false, error: "没有标签页" };

  const settings = await getSettings();
  if (!settings.enabled) {
    return { ok: false, retry: false, error: "自动答题已关闭" };
  }
  if (!settings.autoNext) {
    return { ok: false, retry: false, error: "自动下一集已关闭" };
  }
  if (settings.dryRun) {
    return { ok: false, retry: false, error: "演练模式，不自动下一集" };
  }

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, retry: false, error: "标签页已关闭" };
  }
  if (!matchTarget(tab.url, settings.targetPatterns)) {
    return { ok: false, retry: false, error: "当前页不在目标页面列表" };
  }
  if (!(await hasHostPermission(tab.url))) {
    return { ok: false, retry: false, error: "当前页没有访问权限" };
  }
  if (await isPausedTab(tabId)) {
    return { ok: false, retry: false, error: "本页已暂停" };
  }
  if (isBusy(tabId)) {
    return { ok: false, retry: true, error: "正在处理弹题" };
  }

  // 弹题没关时不要跳集
  let st = null;
  try {
    st = await scanTab(tabId);
  } catch {
    st = null;
  }
  if (st) return { ok: false, retry: true, error: "弹窗未关闭" };

  const key = String(msg.videoKey || "").slice(0, 500);
  if (!key) return { ok: false, retry: false, error: "缺少视频标识" };
  const rec = nextHandled.get(tabId);
  if (rec && rec.key === key && Date.now() - rec.at < NEXT_TTL_MS) {
    return { ok: true, duplicate: true };
  }

  // 目录优先：内容脚本已经在当前项之后找到下一个未完成视频
  if (settings.catalogAuto && msg.catalogIndex != null) {
    let catPrep = null;
    try {
      catPrep = await sendToTab(tabId, {
        type: "PREPARE",
        target: "catalog",
        index: msg.catalogIndex,
        key: msg.catalogKey || "",
      });
    } catch {
      catPrep = null;
    }
    if (catPrep?.rect && catPrep.viewport) {
      try {
        await attach(tabId);
      } catch (e) {
        return {
          ok: false,
          retry: true,
          error: "目录点击调试器失败：" + e.message,
        };
      }
      try {
        await getPointer(tabId).click(tabId, catPrep.rect, catPrep.viewport, {
          skipIdle: true,
          center: true,
          noOvershoot: true,
        });
      } catch (e) {
        return { ok: false, retry: true, error: "目录点击失败：" + e.message };
      }
      nextHandled.set(tabId, { key, at: Date.now() });
      await addLog({
        level: "ok",
        tabId,
        note:
          (msg.periodic ? "定时检查完成，按目录播放：" : "视频播完，按目录播放：") +
          (msg.catalogKey || "") +
          " " +
          (catPrep.text || msg.catalogTitle || "") +
          (catPrep.covered
            ? `（目录项中心被 ${catPrep.hitTop || "其他元素"} 覆盖）`
            : ""),
      });
      return { ok: true, viaCatalog: true };
    }
    // 目录项不可点击时退回原有的“下一集按钮”逻辑
  }

  let prep;
  let hovered = false;
  try {
    // 先 hover 视频，让智慧树这类播放器的悬浮控制条出现
    hovered = await revealPlayerControls(tabId);
    prep = await sendToTab(tabId, { type: "PREPARE", target: "next" });
  } catch {
    return { ok: false, retry: true, error: "content script 不可达" };
  }
  if (!prep?.rect || !prep.viewport) {
    return {
      ok: false,
      retry: true,
      hovered,
      buttonFound: false,
      error: hovered
        ? "hover 后仍未找到下一集按钮"
        : "未找到下一集按钮（hover 未触发）",
    };
  }

  const buttonInfo = {
    buttonFound: true,
    buttonText: prep.text || "",
    fromSelector: prep.fromSelector === true,
    covered: prep.covered === true,
    hitTop: prep.hitTop || "",
  };

  try {
    await attach(tabId);
  } catch (e) {
    return {
      ok: false,
      retry: true,
      hovered,
      ...buttonInfo,
      error: "调试器连接失败：" + e.message,
    };
  }

  try {
    // 自动下一集不能先随机晃开：悬浮控制条可能在晃动时消失。
    // 直接移动到按钮中心，缩短控制条暴露时间。
    await getPointer(tabId).click(tabId, prep.rect, prep.viewport, {
      skipIdle: true,
      center: true,
      noOvershoot: true,
    });
  } catch (e) {
    return {
      ok: false,
      retry: true,
      hovered,
      ...buttonInfo,
      error: "CDP 点击失败：" + e.message,
    };
  }

  nextHandled.set(tabId, { key, at: Date.now() });
  await addLog({
    level: "ok",
    tabId,
    note:
      (msg.periodic ? "定时检查完成，已点下一集" : "视频播完，已点下一集") +
      (prep.text ? `：${prep.text}` : "") +
      (prep.covered
        ? `（注意：按钮中心被 ${prep.hitTop || "其他元素"} 覆盖）`
        : ""),
  });
  return { ok: true };
}

async function tabIsTarget(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const settings = await getSettings();
    return matchTarget(tab.url, settings.targetPatterns);
  } catch {
    return false;
  }
}

chrome.runtime.onInstalled.addListener(() => {
  setupAlarm();
  syncContentScripts()
    .then(() => injectOpenTargets())
    .catch(() => {});
  updateActionState().catch(() => {});
  chrome.runtime.openOptionsPage?.();
});

chrome.runtime.onStartup.addListener(() => {
  setupAlarm();
  syncContentScripts()
    .then(() => injectOpenTargets())
    .catch(() => {});
  updateActionState().catch(() => {});
});

setupAlarm();
syncContentScripts().catch(() => {});
updateActionState().catch(() => {});

// 用户在 Chrome 的扩展详情里手动改站点权限时，也重新同步动态内容脚本
chrome.permissions.onAdded.addListener(() => {
  syncContentScripts()
    .then(() => injectOpenTargets())
    .catch(() => {});
});

chrome.permissions.onRemoved.addListener(() => {
  syncContentScripts().catch(() => {});
});

// content 在弹窗打开期间用长连接保活 SW，避免 10 秒复查期间被回收
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "keepalive") return;
  port.onMessage.addListener(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then((result) => sendResponse(result))
    .catch((e) => sendResponse({ error: e?.message || String(e) }));
  return true;
});

async function handleMessage(msg, sender) {
  const type = msg?.type;

  if (type === "DIALOG_APPEARED") {
    const tabId = sender?.tab?.id;
    if (tabId && captchaTabs.has(tabId)) return { ok: true, captchaActive: true };
    if (tabId && msg.state) {
      handleCandidate(tabId, msg.state).catch((e) => {
        addLog({
          level: "error",
          tabId,
          note: "处理弹题失败：" + e.message,
        }).catch(() => {});
      });
    }
    return { ok: true };
  }

  if (type === "DIALOG_CLOSED") {
    return { ok: true };
  }

  if (type === "YIDUN_FOUND") {
    const tabId = sender?.tab?.id;
    if (!tabId) return { ok: false, error: "没有标签页" };
    if (!captchaTabs.has(tabId)) {
      handleYidun(tabId, msg).catch((e) => {
        addLog({
          level: "error",
          tabId,
          note: "处理安全验证失败：" + e.message,
        }).catch(() => {});
      });
    }
    return { ok: true };
  }

  if (type === "EXAM_START") {
    const tabId = msg.tabId || sender?.tab?.id;
    try {
      return await startExam(tabId);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  if (type === "GET_CATALOG") {
    const tabId = msg.tabId;
    if (!tabId) return { error: "没有标签页" };
    try {
      if (!(await tabIsTarget(tabId))) {
        return { error: "当前页不是目标页面" };
      }
      const ok = await ensureContent(tabId);
      if (!ok) return { error: "content script 未注入" };
      return await sendToTab(tabId, { type: "GET_CATALOG" });
    } catch (e) {
      return { error: e.message };
    }
  }

  if (type === "VIDEO_ENDED") {
    const tabId = sender?.tab?.id;
    try {
      return await handleVideoEnded(tabId, msg);
    } catch (e) {
      return { ok: false, retry: false, error: e.message };
    }
  }

  if (type === "PLAY_VIDEO") {
    const tabId = sender?.tab?.id;
    try {
      return await handlePlayVideo(tabId, msg);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  if (type === "AUTO_NEXT_FAILED") {
    const d = msg.detail || {};
    await addLog({
      level: "warn",
      tabId: sender?.tab?.id,
      note: "自动下一集失败：" + (msg.error || "未知错误"),
      nextAttempts: d.attempts || 0,
      nextLastError: d.lastError || "",
      nextErrors: Array.isArray(d.errors)
        ? d.errors.join(" | ").slice(0, 800)
        : "",
      nextButton: d.lastButton || "",
      nextButtonFound: d.lastButtonFound === true,
      nextFromSelector: d.lastFromSelector === true,
      nextHovered: d.lastHovered === true,
      nextCovered: d.lastCovered === true,
      nextHitTop: d.lastHitTop || "",
      nextSelector: d.selector || "",
      nextDialog: d.dialogOpen === true,
      nextUrl: String(d.url || "").slice(0, 300),
      nextTitle: String(d.title || "").slice(0, 80),
      nextBtn: d.nextBtn ? JSON.stringify(d.nextBtn).slice(0, 300) : "",
      nextVideo: d.video ? JSON.stringify(d.video).slice(0, 500) : "",
    });
    return { ok: true };
  }

  if (type === "PROBE_NEXT") {
    await revealPlayerControls(msg.tabId);
    return await sendToTab(msg.tabId, { type: "PROBE_NEXT" });
  }

  if (type === "SET_ENABLED") {
    const settings = await getSettings();
    settings.enabled = !!msg.enabled;
    await chrome.storage.local.set({ settings });
    await setupAlarm(true);
    await updateActionState();
    if (settings.enabled) await injectOpenTargets();
    return { ok: true, enabled: settings.enabled };
  }

  if (type === "GET_STATUS") {
    const tabId = msg.tabId;
    const settings = await getSettings();

    let tab = null;
    try {
      if (tabId) tab = await chrome.tabs.get(tabId);
    } catch {
      tab = null;
    }

    let dialog = null;
    try {
      if (tabId) dialog = await scanTab(tabId);
    } catch {
      dialog = null;
    }

    const exam = tabId ? examRuns.get(tabId) : null;
    return {
      enabled: settings.enabled,
      dryRun: settings.dryRun,
      hasKey: !!settings.llm.apiKey,
      model: settings.llm.model,
      baseUrl: settings.llm.baseUrl,
      targetPatterns: settings.targetPatterns,
      autoNext: settings.autoNext,
      exam: exam
        ? {
            active: !!exam.active,
            total: Array.isArray(exam.entries) ? exam.entries.length : 0,
            done: exam.done?.size || 0,
          }
        : null,
      isTarget: matchTarget(tab?.url, settings.targetPatterns),
      hostGranted: await hasHostPermission(tab?.url),
      paused: tabId ? await isPausedTab(tabId) : false,
      pauseReason: tabId ? await getPauseReason(tabId) : "",
      busy: tabId ? isBusy(tabId) : false,
      dialog: dialog
        ? {
            found: true,
            type: dialog.type,
            answered: dialog.answered,
            question: String(dialog.question || "").slice(0, 70),
          }
        : { found: false },
    };
  }

  if (type === "TOGGLE_PAUSE") {
    const tabId = msg.tabId;
    const paused = !(await isPausedTab(tabId));
    await setPausedTab(tabId, paused, "手动暂停");
    if (!paused) {
      // 恢复后立刻补扫一次（非目标页面不注入）
      try {
        if (!(await tabIsTarget(tabId))) return { paused };
        await ensureContent(tabId);
        const st = await scanTab(tabId);
        if (st && !st.answered) handleCandidate(tabId, st).catch(() => {});
      } catch {
        // ignore
      }
    }
    return { paused };
  }

  if (type === "SCAN_NOW") {
    const tabId = msg.tabId;
    const isTarget = await tabIsTarget(tabId);
    if (!msg.scanOnly && !isTarget) {
      return {
        found: false,
        isTarget: false,
        error: "当前页不在目标页面列表，先「将本页加入目标」",
      };
    }

    const ok = await ensureContent(tabId);
    if (!ok) return { found: false, isTarget, error: "content script 未注入" };
    const st = await scanTab(tabId);

    if (st && !st.answered && !msg.scanOnly) {
      handleCandidate(tabId, st).catch(() => {});
    }

    return {
      found: !!st,
      isTarget,
      state: st
        ? {
            type: st.type,
            answered: st.answered,
            question: String(st.question || "").slice(0, 80),
          }
        : null,
    };
  }

  if (type === "LIST_TABS") {
    const settings = await getSettings();
    let tabs = [];
    try {
      tabs = await chrome.tabs.query({});
    } catch {
      tabs = [];
    }

    return {
      tabs: tabs
        .filter((t) => t.id != null && /^https?:/i.test(t.url || ""))
        .map((t) => ({
          id: t.id,
          title: t.title || "",
          url: t.url || "",
          windowId: t.windowId,
          active: !!t.active,
          lastAccessed: typeof t.lastAccessed === "number" ? t.lastAccessed : 0,
          target: matchTarget(t.url, settings.targetPatterns),
        }))
        .sort(
          (a, b) =>
            Number(b.target) - Number(a.target) ||
            b.lastAccessed - a.lastAccessed
        ),
    };
  }

  if (type === "DEBUG_STATUS") {
    const tabId = msg.tabId;
    const settings = await getSettings();

    let tab = null;
    try {
      if (tabId != null) tab = await chrome.tabs.get(tabId);
    } catch {
      tab = null;
    }

    let content = false;
    let state = null;
    if (tab?.id != null) {
      try {
        content = !!(await sendToTab(tab.id, { type: "PING" }))?.ok;
      } catch {
        content = false;
      }
      try {
        state = await scanTab(tab.id);
      } catch {
        state = null;
      }
    }

    // 不把明文 Key 带到调试页
    const safe = JSON.parse(JSON.stringify(settings));
    if (safe.llm.apiKey) {
      safe.llm.apiKey = "••••" + safe.llm.apiKey.slice(-4);
    }

    return {
      version: chrome.runtime.getManifest().version,
      at: new Date().toISOString(),
      tab: tab
        ? {
            id: tab.id,
            url: tab.url || "",
            title: tab.title || "",
            active: !!tab.active,
            status: tab.status || "",
          }
        : null,
      targetPatterns: settings.targetPatterns,
      autoNext: settings.autoNext,
      nextSelector: settings.nextSelector,
      isTarget: matchTarget(tab?.url, settings.targetPatterns),
      hostGranted: await hasHostPermission(tab?.url),
      content,
      debuggerAttached: tab?.id != null && isAttached(tab.id),
      busy: tab?.id != null && isBusy(tab.id),
      paused: tab?.id != null ? await isPausedTab(tab.id) : false,
      pauseReason: tab?.id != null ? await getPauseReason(tab.id) : "",
      settings: safe,
      state,
    };
  }

  if (type === "ADD_TARGET") {
    const pattern = normalizePattern(msg.pattern);
    if (!pattern) return { error: "无效的目标页面规则" };

    // *:// 需要 http 和 https 都有权限，否则只注册有权限的一边
    const variants = schemeVariants(pattern);
    let granted = variants.length > 0;
    for (const v of variants) {
      const origin = originPatternOf(v);
      let ok = false;
      try {
        if (origin) ok = await chrome.permissions.contains({ origins: [origin] });
        if (!ok) ok = await chrome.permissions.contains({ origins: [v] });
      } catch {
        ok = false;
      }
      if (!ok) {
        granted = false;
        break;
      }
    }
    if (!granted) {
      return { error: "没有该页面的访问权限，请重试并允许" };
    }

    const settings = await getSettings();
    if (!settings.targetPatterns.includes(pattern)) {
      settings.targetPatterns.push(pattern);
      await chrome.storage.local.set({ settings });
    }

    await syncContentScripts();
    if (msg.tabId != null) {
      try {
        await ensureContent(msg.tabId);
      } catch {
        // ignore
      }
    }
    await injectOpenTargets();

    return { ok: true, targetPatterns: settings.targetPatterns };
  }

  if (type === "ENSURE_CONTENT") {
    const ok = await ensureContent(msg.tabId);
    return { ok };
  }

  if (type === "ATTACH_DEBUGGER") {
    await attach(msg.tabId);
    return { ok: true };
  }

  if (type === "DETACH_DEBUGGER") {
    await detach(msg.tabId);
    return { ok: true };
  }

  if (type === "HIGHLIGHT") {
    return await sendToTab(msg.tabId, { type: "HIGHLIGHT" });
  }

  if (type === "TEST_LLM") return testConnection();

  if (type === "GET_LOGS") return { logs: await getLogs() };

  if (type === "CLEAR_LOGS") {
    await clearLogs();
    return { ok: true };
  }

  if (type === "SETTINGS_CHANGED") {
    await setupAlarm(true);
    await syncContentScripts();
    await injectOpenTargets();
    await updateActionState();
    return { ok: true };
  }

  return { error: "unknown message: " + type };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  nextHandled.delete(tabId);
  cleanup(tabId);
  detach(tabId).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "loading") {
    nextHandled.delete(tabId);
    resetPointer(tabId);
  }
  if (info.status === "complete") {
    setTimeout(async () => {
      try {
        if (!(await tabIsTarget(tabId))) return;
        await ensureContent(tabId);
        const st = await scanTab(tabId);
        if (st && !st.answered) handleCandidate(tabId, st).catch(() => {});
      } catch {
        // ignore
      }
    }, 2500);
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source?.tabId != null) forget(source.tabId);
});

// 兜底扫描：默认每 2 分钟（可在设置页改）。即时检测主要靠 content 的 MutationObserver。
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "scan") return;
  const settings = await getSettings();
  if (!settings.enabled) return;

  const granted = await grantedPatterns(settings.targetPatterns);
  if (!granted.length) return;

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: granted });
  } catch {
    return;
  }

  for (const tab of tabs) {
    if (!tab.id) continue;
    try {
      await ensureContent(tab.id);
      const st = await scanTab(tab.id);
      if (st && !isBusy(tab.id)) {
        handleCandidate(tab.id, st).catch(() => {});
      }
    } catch {
      // 忽略单个标签页的失败
    }
  }
});
