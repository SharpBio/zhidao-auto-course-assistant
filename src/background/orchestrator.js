import { sleep, rand, setEqual } from "../shared/util.js";
import { matchTarget, originPatternOf, patternFromUrl, schemeVariants } from "../shared/targets.js";
import { getSettings } from "./settings.js";
import { solve } from "./llm.js";
import { attach } from "./cdp.js";
import { Pointer } from "./mouse.js";
import { addLog } from "./log.js";
import { scanTab, prepare } from "./content-client.js";

const pointers = new Map();
const busyTabs = new Set();
const lastHandled = new Map(); // tabId -> {sig, at, ttl}
const warnedNoKey = new Set();
const BUILD = "2026-12-04T19:35";

class DisabledStop extends Error {
  constructor() {
    super("自动答题已关闭");
    this.name = "DisabledStop";
  }
}

/** 每一步点击前复查开关，关闭后尽快停下，不把本轮当失败暂停 */
async function ensureEnabled() {
  const settings = await getSettings();
  if (!settings.enabled) throw new DisabledStop();
}

export function getPointer(tabId) {
  let p = pointers.get(tabId);
  if (!p) {
    p = new Pointer();
    pointers.set(tabId, p);
  }
  return p;
}

export function resetPointer(tabId) {
  pointers.delete(tabId);
}

export function isBusy(tabId) {
  return busyTabs.has(tabId);
}

export function cleanup(tabId) {
  pointers.delete(tabId);
  busyTabs.delete(tabId);
  lastHandled.delete(tabId);
  warnedNoKey.delete(tabId);
  isPausedTab(tabId)
    .then((paused) => {
      if (paused) return setPausedTab(tabId, false);
      return null;
    })
    .catch(() => {});
}

export async function isPausedTab(tabId) {
  const { pausedTabs = [] } = await chrome.storage.session.get({
    pausedTabs: [],
  });
  return Array.isArray(pausedTabs) && pausedTabs.includes(tabId);
}

export async function getPauseReason(tabId) {
  const key = `pauseReason:${tabId}`;
  const obj = await chrome.storage.session.get(key);
  return obj[key] || "";
}

export async function setPausedTab(tabId, on, reason = "") {
  const { pausedTabs = [] } = await chrome.storage.session.get({
    pausedTabs: [],
  });
  const set = new Set(Array.isArray(pausedTabs) ? pausedTabs : []);
  if (on) set.add(tabId);
  else set.delete(tabId);
  await chrome.storage.session.set({ pausedTabs: [...set] });

  const key = `pauseReason:${tabId}`;
  if (on) await chrome.storage.session.set({ [key]: reason || "已暂停" });
  else await chrome.storage.session.remove(key);

  try {
    if (on) {
      await chrome.action.setBadgeText({ tabId, text: "!" });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#c0392b" });
    } else {
      await chrome.action.setBadgeText({ tabId, text: "" });
    }
  } catch {
    // 标签页可能已关闭
  }
}

async function pause(tabId, reason) {
  await addLog({ level: "error", tabId, note: "已暂停：" + reason });
  await setPausedTab(tabId, true, reason);
}

/**
 * 目标规则命中还不够，还要确认 host 权限仍在。
 * 用户可能在 Chrome 扩展详情里撤销站点访问，此时已注入的 content 不能再答题。
 */
async function hasPagePermission(url, patterns) {
  try {
    const host = patternFromUrl(url);
    if (host && (await chrome.permissions.contains({ origins: [host] }))) {
      return true;
    }
    for (const p of patterns) {
      if (!matchTarget(url, p)) continue;
      for (const v of schemeVariants(p)) {
        if (!matchTarget(url, v)) continue;
        const origin = originPatternOf(v);
        if (origin && (await chrome.permissions.contains({ origins: [origin] }))) {
          return true;
        }
        if (await chrome.permissions.contains({ origins: [v] })) return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

export async function handleCandidate(tabId, pushedState) {
  if (busyTabs.has(tabId)) return;

  const settings = await getSettings();
  if (!settings.enabled) return;

  // 目标页面可自定义：已从目标列表移除的页面，即使 content 还在也不能作答
  let url = "";
  try {
    url = (await chrome.tabs.get(tabId))?.url || "";
  } catch {
    return;
  }
  if (!matchTarget(url, settings.targetPatterns)) return;
  if (!(await hasPagePermission(url, settings.targetPatterns))) return;

  if (await isPausedTab(tabId)) return;

  if (!settings.llm.apiKey) {
    if (!warnedNoKey.has(tabId)) {
      warnedNoKey.add(tabId);
      await addLog({
        level: "warn",
        tabId,
        note: "未配置 API Key，无法作答（到扩展设置页填写并保存）",
      });
    }
    return;
  }

  const sig = pushedState?.signature;
  const prev = lastHandled.get(tabId);
  if (
    prev &&
    sig &&
    prev.sig === sig &&
    Date.now() - prev.at < (prev.ttl || 20000)
  ) {
    return;
  }

  busyTabs.add(tabId);
  try {
    await run(tabId, settings);
  } catch (e) {
    if (e instanceof DisabledStop) {
      await addLog({
        level: "info",
        tabId,
        note: "自动答题已关闭，停止本轮",
      });
      return;
    }
    await addLog({ level: "error", tabId, note: "执行失败：" + e.message });
    await pause(tabId, e.message);
  } finally {
    busyTabs.delete(tabId);
  }
}

async function clickLetter(tabId, pointer, letter, opts = {}) {
  const prep = await prepare(tabId, "option", letter);
  if (!prep.rect || !prep.viewport) return false;

  const targets =
    Array.isArray(prep.targets) && prep.targets.length
      ? prep.targets
      : [{ kind: "default", rect: prep.rect }];

  let clicked = false;
  for (const target of targets) {
    if (!target?.rect) continue;
    await pointer.click(tabId, target.rect, prep.viewport);
    clicked = true;
    if (!opts.adaptive) return true;

    await sleep(320);
    let st = null;
    try {
      st = await scanTab(tabId);
    } catch {
      st = null;
    }
    if (!st) return true;
    const opt = (st.options || []).find((o) => o.letter === letter);
    if (opt?.selected) return true;
    // 该站点允许判题后改选，所以即使已经判题也继续尝试下一个落点。
  }
  return clicked;
}

/** 点完轮询判题结果，给站点留出异步渲染/服务端判题的时间 */
async function waitAnswered(tabId, timeoutMs = 1500) {
  const end = Date.now() + timeoutMs;
  let st = await scanTab(tabId);
  while (st && !st.answered && Date.now() < end) {
    await sleep(200);
    st = await scanTab(tabId);
  }
  return st;
}

async function run(tabId, settings) {
  let st = await scanTab(tabId);
  if (!st) return;

  // 弹窗 DOM 可能比选项先渲染出来；不要第一眼少于 2 个就直接跳过
  if (!Array.isArray(st.options) || st.options.length < 2) {
    for (let i = 0; i < 7; i++) {
      await sleep(350);
      const next = await scanTab(tabId);
      if (!next) return;
      st = next;
      if (Array.isArray(st.options) && st.options.length >= 2) break;
    }
  }

  if (!Array.isArray(st.options) || st.options.length < 2) {
    await addLog({
      level: "info",
      tabId,
      type: st.type,
      q: String(st.question || "").slice(0, 100),
      note: `等待选项渲染后仍少于 2 个，跳过（识别到 ${
        Array.isArray(st.options) ? st.options.length : 0
      } 个）`,
    });
    return;
  }

  const qtype = st.type;
  const t0 = Date.now();
  const clicked = [];

  if (!st.answered) {
    const plan = await solve(st, settings);
    await ensureEnabled();

    await addLog({
      level: "plan",
      tabId,
      type: qtype,
      q: st.question.slice(0, 100),
      order: plan.order.join(""),
      confidence: plan.confidence,
      reason: plan.reason,
      build: BUILD,
      note: settings.dryRun ? "演练模式：不点击" : "开始作答",
    });

    if (settings.dryRun) {
      lastHandled.set(tabId, {
        sig: st.signature,
        at: Date.now(),
        ttl: 10 * 60 * 1000,
      });
      return;
    }

    await attach(tabId);
    const pointer = getPointer(tabId);
    let answered = false;

    if (qtype === "multi") {
      // 多选：按排序逐个点，每点一个就探测是否已亮出正确答案
      for (const letter of plan.order) {
        await ensureEnabled();
        st = await scanTab(tabId);
        if (!st) break;
        if (st.answered) {
          answered = true;
          break;
        }
        const opt = st.options.find((o) => o.letter === letter);
        if (!opt || opt.selected) continue;
        if (await clickLetter(tabId, pointer, letter)) {
          clicked.push(letter);
          st = await waitAnswered(tabId, 1200);
          if (st?.answered) {
            answered = true;
            break;
          }
        }
      }
      if (!answered) {
        st = await scanTab(tabId);
        answered = !!st?.answered;
      }
    } else {
      await ensureEnabled();
      const letter = plan.order[0];
      if (!(await clickLetter(tabId, pointer, letter, { adaptive: true }))) {
        throw new Error(`找不到可点击的选项 ${letter}`);
      }
      clicked.push(letter);

      st = await waitAnswered(tabId, 1800);
      answered = !!st?.answered;

      if (!answered) {
        if (st && !st.answered) {
          await ensureEnabled();
          await clickLetter(tabId, pointer, letter, { adaptive: true });
        }
        st = await waitAnswered(tabId, 1800);
        answered = !!st?.answered;
      }
    }

    if (!answered) {
      st = await waitAnswered(tabId, 1500);
      answered = !!st?.answered;
    }

    await ensureEnabled();

    if (!st) {
      await addLog({ level: "info", tabId, note: "弹窗在作答过程中消失" });
      return;
    }
    if (!st.answered) {
      const selectedNow = st.options
        .filter((o) => o.selected)
        .map((o) => o.letter)
        .join("");
      await addLog({
        level: "error",
        tabId,
        note: "点击后没有触发判题",
        clicked: clicked.join(""),
        chosen: selectedNow,
        feedback: st.feedback || "",
        answerText: String(st.answerText || "").slice(0, 80),
      });
      await pause(tabId, "点击后没有触发判题");
      return;
    }

    // 关键：判题后固定等 10 秒再复查
    await ensureEnabled();
    await sleep(settings.verifyDelayMs);
    await ensureEnabled();
    st = await scanTab(tabId);
    if (!st) {
      await addLog({ level: "info", tabId, note: "复查时弹窗已消失" });
      return;
    }
    if (!st.answered) {
      await pause(tabId, "复查时仍没有判题结果");
      return;
    }
  } else {
    if (settings.dryRun) return;
    await ensureEnabled();
    // 上一次流程可能答完题但没来得及关（例如 SW 被回收），这里补收尾
    await addLog({ level: "info", tabId, note: "弹窗已判题，检查一致性后关闭" });
    await sleep(600);
    await ensureEnabled();
    st = await scanTab(tabId);
    if (!st) return;
  }

  await ensureEnabled();
  await attach(tabId);
  const pointer = getPointer(tabId);

  const validLetters = new Set(st.options.map((o) => o.letter));
  let correct = new Set(
    (st.correctLetters || []).filter((l) => validLetters.has(l))
  );

  // 判断题部分站点只显示“正确/错误”，不生成“正确答案：X”。
  // 用刚才实际点击的字母兜底：正确则点的那项就是答案；错误则另一项是答案。
  if (!correct.size && st.feedback && clicked.length) {
    const clickedSet = new Set(clicked.filter((l) => validLetters.has(l)));
    if (st.feedback === "right" && clickedSet.size) {
      correct = clickedSet;
    } else if (
      st.feedback === "wrong" &&
      qtype === "judge" &&
      validLetters.size === 2 &&
      clickedSet.size === 1
    ) {
      correct = new Set([...validLetters].filter((l) => !clickedSet.has(l)));
    }
  }

  if (!correct.size) {
    await addLog({
      level: "error",
      tabId,
      note: "判题后没有解析到正确答案",
      answerText: st.answerText || "",
      feedback: st.feedback || "",
      chosen: st.options
        .filter((o) => o.selected)
        .map((o) => o.letter)
        .join(""),
    });
    await pause(tabId, "没有解析到正确答案");
    return;
  }

  let selected = new Set(
    st.options.filter((o) => o.selected).map((o) => o.letter)
  );
  let fixed = false;

  if (!setEqual(selected, correct)) {
    if (!settings.autoCorrect) {
      await addLog({
        level: "error",
        tabId,
        note: "答案不一致，且未开启自动纠正",
        chosen: [...selected].join(""),
        selectedBy: (st.options || [])
          .filter((o) => o.selected)
          .map((o) => `${o.letter}:${o.selectedBy || "?"}`)
          .join(","),
        correct: [...correct].join(""),
      });
      await pause(tabId, "答案不一致");
      return;
    }

    await addLog({
      level: "warn",
      tabId,
      note: "答案不一致，开始改选",
      chosen: [...selected].join(""),
      selectedBy: (st.options || [])
        .filter((o) => o.selected)
        .map((o) => `${o.letter}:${o.selectedBy || "?"}`)
        .join(","),
      clicked: clicked.join(""),
      correct: [...correct].join(""),
    });

    const seq = [];
    if (qtype === "multi") {
      for (const letter of selected) if (!correct.has(letter)) seq.push(letter);
      for (const letter of correct) if (!selected.has(letter)) seq.push(letter);
    } else {
      for (const letter of correct) if (!selected.has(letter)) seq.push(letter);
    }

    const adaptive = qtype !== "multi";
    for (const letter of seq) {
      await ensureEnabled();
      if (await clickLetter(tabId, pointer, letter, { adaptive })) {
        clicked.push(letter);
        await sleep(rand(240, 420));
      }
    }

    await sleep(1200);
    const after = await scanTab(tabId);
    if (after) {
      st = after;
      selected = new Set(
        after.options.filter((o) => o.selected).map((o) => o.letter)
      );
      fixed = setEqual(selected, correct);
    } else {
      fixed = true; // 弹窗自行消失，视为已通过
    }

    if (!fixed) {
      await addLog({
        level: "error",
        tabId,
        note: "改选后仍不一致",
        chosen: [...selected].join(""),
        selectedBy: (after?.options || [])
          .filter((o) => o.selected)
          .map((o) => `${o.letter}:${o.selectedBy || "?"}`)
          .join(","),
        correct: [...correct].join(""),
      });
      await pause(tabId, "改选失败");
      return;
    }
  }

  await ensureEnabled();
  const closed = await closeDialog(tabId, pointer);
  if (!closed) {
    await addLog({ level: "error", tabId, note: "关闭弹窗失败" });
    await pause(tabId, "关闭弹窗失败");
    return;
  }

  lastHandled.set(tabId, {
    sig: st.signature,
    at: Date.now(),
    ttl: 60 * 1000,
  });

  await addLog({
    level: "ok",
    tabId,
    type: qtype,
    q: st.question.slice(0, 100),
    chosen: [...selected].join(""),
    selectedBy: (st.options || [])
      .filter((o) => o.selected)
      .map((o) => `${o.letter}:${o.selectedBy || "?"}`)
      .join(","),
    correct: [...correct].join(""),
    fixed,
    ms: Date.now() - t0,
  });

  await sleep(1200);
}

async function closeDialog(tabId, pointer) {
  let st = await scanTab(tabId);
  if (!st) return true;

  let prep = await prepare(tabId, "close");
  if (prep.rect && prep.viewport) {
    await pointer.click(tabId, prep.rect, prep.viewport);
    await sleep(rand(500, 750));
  }

  st = await scanTab(tabId);
  if (!st) return true;

  prep = await prepare(tabId, "closeX");
  if (prep.rect && prep.viewport) {
    await pointer.click(tabId, prep.rect, prep.viewport);
    await sleep(rand(500, 750));
  }

  st = await scanTab(tabId);
  return !st;
}
