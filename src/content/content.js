// 内容脚本：弹窗识别/抽取、视频保活、SW 保活长连接
(() => {
  "use strict";
  if (window.__TQ_EXT_LOADED__) return;
  window.__TQ_EXT_LOADED__ = true;

  const DIALOG_SELECTOR = 'div.el-dialog[aria-label="弹题测验"]';

  // ---------- 设置同步 ----------
  let autoResume = true;
  let engineEnabled = true;
  let autoNext = true;
  let nextSelector = "";
  let catalogAuto = true;
  let catalogSelector = "";
  let captchaAuto = true;
  let captchaActive = false;
  let captchaSent = false;
  let captchaBusy = false;
  let captchaActiveAt = 0;

  function findPlayOverlay() {
    const nodes = [
      ...document.querySelectorAll("#playButton .bigPlayButton"),
      ...document.querySelectorAll("#playButton"),
      ...document.querySelectorAll(".playButton .bigPlayButton"),
    ];
    return nodes.find((el) => visible(el)) || null;
  }

  function catalogCurrentRow() {
    if (!catalogAuto) return null;
    const cat = scanCatalog(false);
    return cat.currentIndex >= 0 ? cat.rows[cat.currentIndex] : null;
  }

  let playClickAt = 0;

  async function requestPlay(reason = "") {
    if (Date.now() - playClickAt < 1800) return;
    playClickAt = Date.now();
    const video = mainVideo();
    try {
      const res = await requestBg({ type: "PLAY_VIDEO", reason });
      if (!res?.ok) return;
    } catch {
      return;
    }
    // 站点的大播放按钮有时只负责恢复 UI，不会把 ended 视频重新拉到 0；
    // 这里只作为兜底，仍然先走 CDP 点击真实按钮。
    setTimeout(() => {
      if (!autoResume) return;
      const v = mainVideo();
      if (!v || !v.paused) return;
      try {
        if (v.ended) v.currentTime = 0;
        const p = v.play();
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch {
        // ignore
      }
    }, 900);
  }

  function applySettings(settings) {
    const prevSelector = nextSelector;
    autoResume = !settings || settings.autoResumeVideo !== false;
    engineEnabled = !settings || settings.enabled !== false;
    autoNext = !settings || settings.autoNext !== false;
    nextSelector = String(settings?.nextSelector || "").trim();
    catalogAuto = !settings || settings.catalogAuto !== false;
    catalogSelector = String(settings?.catalogSelector || "").trim();
    captchaAuto = !settings || settings.captchaAuto !== false;
    if ((!captchaAuto || !engineEnabled) && captchaActive) {
      captchaActive = false;
      captchaSent = false;
      captchaActiveAt = 0;
      resumeAfterCaptcha();
    }
    if (!captchaAuto) {
      captchaActive = false;
      captchaSent = false;
      captchaActiveAt = 0;
    }
    // 改了选择器后，之前“没找到按钮”的放弃状态应该重置，允许重新尝试
    if (prevSelector !== nextSelector) {
      nextHandled = new WeakSet();
      nextAttempts = new WeakMap();
    }
  }

  try {
    chrome.storage.local.get("settings", ({ settings }) => {
      applySettings(settings);
      kickAutoNext();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes.settings) return;
      applySettings(changes.settings.newValue);
      kickAutoNext();
    });
  } catch {
    // 读不到设置时保持默认开启
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const vp = () => ({
    w: Math.max(1, window.innerWidth),
    h: Math.max(1, window.innerHeight),
  });

  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  }

  function rectOf(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r || r.width < 1 || r.height < 1) return null;
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }

  function hitTest(el) {
    try {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(
        r.left + r.width / 2,
        r.top + r.height / 2
      );
      if (!top) return { covered: true, hitTop: "null" };
      return {
        covered: !(top === el || el.contains(top)),
        hitTop: `${top.tagName}.${String(top.className || "").slice(0, 50)}`,
      };
    } catch {
      return { covered: true, hitTop: "hitTest-error" };
    }
  }

  function visible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return (
      cs.display !== "none" &&
      cs.visibility !== "hidden" &&
      cs.opacity !== "0"
    );
  }

  function findDialog() {
    const nodes = document.querySelectorAll(DIALOG_SELECTOR);
    for (const el of nodes) {
      if (visible(el)) return el;
    }
    return null;
  }

  // ---------- 自动下一集 ----------
  const watchedVideos = new WeakSet();
  let nextHandled = new WeakSet();
  let nextAttempts = new WeakMap(); // video -> { tries, timer }
  const nextKeys = new WeakMap(); // 同一次 ended 的重试共享 key；重播/换集后换新 key
  const nextSnapshots = new WeakMap(); // video -> ended 时的 url/src/duration
  let activeVideo = null; // 最近实际播放的主视频，防止旧/隐藏 video 的 ended 误触发
  let nextInFlight = false;

  function safeQueryAll(selector) {
    if (!selector) return [];
    try {
      return [...document.querySelectorAll(selector)];
    } catch {
      return [];
    }
  }

  function clickableOf(el) {
    return (
      el.closest(
        'button, a, [role="button"], .btn, li, #nextBtn, .nextButton'
      ) || el
    );
  }

  /** 先按设置里的 CSS 选择器找，找不到再按文本/类名猜测“下一集”按钮 */
  function findNextButton() {
    const selectorEls = new Set([
      ...safeQueryAll(nextSelector),
      // 智慧树等播放器常见的悬浮“下一集”控件
      ...safeQueryAll("#nextBtn, .nextButton"),
    ]);
    const raw = [
      ...selectorEls,
      ...document.querySelectorAll(
        'button, a, [role="button"], .btn, [class*="next" i], [title*="下一"], [aria-label*="下一"], [title*="Next" i], [aria-label*="Next" i], li'
      ),
    ];
    const seen = new Set();
    let best = null;
    let bestScore = -Infinity;

    for (const rawEl of raw) {
      if (!rawEl) continue;
      const el = clickableOf(rawEl);
      if (!el || seen.has(el)) continue;
      seen.add(el);

      let r;
      try {
        r = el.getBoundingClientRect();
      } catch {
        continue;
      }
      if (!r || r.width < 4 || r.height < 4) continue;
      if (
        r.width > window.innerWidth * 0.9 ||
        r.height > window.innerHeight * 0.5
      ) {
        continue;
      }

      const cs = getComputedStyle(el);
      if (
        cs.display === "none" ||
        cs.visibility === "hidden" ||
        cs.opacity === "0" ||
        cs.pointerEvents === "none"
      ) {
        continue;
      }

      const cls = String(el.className || "");
      if (
        el.disabled ||
        el.getAttribute("aria-disabled") === "true" ||
        /(^|\s)(disabled|is-disabled)(\s|$)/.test(cls)
      ) {
        continue;
      }

      const text = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (text.length > 30) continue;
      const aria = el.getAttribute("aria-label") || "";
      const title = el.getAttribute("title") || "";
      const meta = [aria, title, cls, el.id].join(" ");
      if (
        /上一|上个|prev|previous|最后一|已结束|暂无|预告|下一页|上一页/i.test(
          text + " " + meta
        )
      ) {
        continue;
      }

      const textNext =
        /^(?:播放\s*)?(?:下一[集节讲课文个]|下集|next(?:\s*(?:episode|video|lesson))?)$/i.test(
          text
        ) ||
        (/下一[集节讲课文个]/.test(text) && text.length <= 18);
      const metaNext =
        /下一[集节讲课文]|next\s*(?:episode|video|lesson)/i.test(meta) ||
        /(?:^|[-_\s])next(?:$|[-_\s])/i.test(cls) ||
        /\bnext(?:Btn|Button|Episode|Video|Lesson)\b/i.test(meta);
      const fromSelector = selectorEls.has(rawEl);

      if (!fromSelector && !textNext && !metaNext) continue;

      let score = 0;
      if (fromSelector) score += 100;
      if (textNext) score += 30;
      if (metaNext) score += 20;
      if (el.tagName === "BUTTON" || el.tagName === "A") score += 10;
      if (el.getAttribute("role") === "button") score += 6;
      if (/btn|button/i.test(cls)) score += 5;

      if (score > bestScore) {
        bestScore = score;
        best = { el, text: text.slice(0, 40), fromSelector };
      }
    }
    return best;
  }

  function mainVideo() {
    const videos = [...document.querySelectorAll("video")];
    if (!videos.length) return null;
    let best = videos[0];
    let bestArea = -1;
    for (const video of videos) {
      const r = video.getBoundingClientRect();
      const area = Math.max(0, r.width) * Math.max(0, r.height);
      if (area > bestArea) {
        bestArea = area;
        best = video;
      }
    }
    return best;
  }

  function nextKeyFor(video) {
    let key = nextKeys.get(video);
    if (!key) {
      key = [
        location.href,
        video.currentSrc || video.src || "",
        Date.now().toString(36),
        Math.random().toString(36).slice(2),
      ].join("|");
      nextKeys.set(video, key);
    }
    return key;
  }

  function nextBtnDiagnostic() {
    const el = document.querySelector("#nextBtn, .nextButton");
    if (!el) return { present: false };
    try {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        present: true,
        visible:
          r.width > 1 &&
          r.height > 1 &&
          cs.display !== "none" &&
          cs.visibility !== "hidden" &&
          cs.opacity !== "0",
        width: Math.round(r.width),
        height: Math.round(r.height),
        text: (el.textContent || "").trim().slice(0, 40),
        className: String(el.className || "").slice(0, 80),
      };
    } catch {
      return { present: true, error: "读取 #nextBtn 失败" };
    }
  }

  function videoDiagnostic(video) {
    if (!video) return null;
    let rect = null;
    try {
      const r = video.getBoundingClientRect();
      rect = {
        x: Math.round(r.x),
        y: Math.round(r.y),
        w: Math.round(r.width),
        h: Math.round(r.height),
      };
    } catch {
      // ignore
    }
    return {
      src: String(video.currentSrc || video.src || "").slice(0, 180),
      duration: Number.isFinite(video.duration)
        ? Math.round(video.duration * 10) / 10
        : null,
      currentTime: Math.round((video.currentTime || 0) * 10) / 10,
      ended: !!video.ended,
      paused: !!video.paused,
      readyState: video.readyState,
      rect,
    };
  }

  function recordNextIssue(video, message, extra = {}) {
    const st =
      nextAttempts.get(video) || { tries: 0, timer: null, errors: [] };
    st.lastError = String(message || "未知错误").slice(0, 300);
    st.errors = Array.isArray(st.errors) ? st.errors : [];
    if (!st.errors.includes(st.lastError)) st.errors.push(st.lastError);
    if (st.errors.length > 8) st.errors.shift();
    Object.assign(st, extra);
    nextAttempts.set(video, st);
    return st;
  }

  function failNext(video, error) {
    const st = nextAttempts.get(video) || {};
    const detail = {
      attempts: st.tries || 0,
      lastError: st.lastError || String(error || ""),
      errors: Array.isArray(st.errors) ? st.errors : [],
      lastButton: st.lastButton || "",
      lastButtonFound: st.lastButtonFound === true,
      lastFromSelector: st.lastFromSelector === true,
      lastHovered: st.lastHovered === true,
      lastCovered: st.lastCovered === true,
      lastHitTop: st.lastHitTop || "",
      selector: nextSelector,
      url: location.href,
      title: String(document.title || "").slice(0, 80),
      dialogOpen: !!findDialog(),
      nextBtn: nextBtnDiagnostic(),
      video: videoDiagnostic(video),
      at: new Date().toISOString(),
    };
    nextHandled.add(video);
    clearNextTimer(video);
    sendBg({
      type: "AUTO_NEXT_FAILED",
      error: error || st.lastError || "自动下一集失败",
      videoKey: nextKeyFor(video),
      detail,
    });
  }

  function requestBg(msg, timeoutMs = 8000) {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve({ ok: false, error: "后台响应超时", retry: true });
      }, timeoutMs);
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: err.message, retry: true });
          else resolve(res || { ok: false, error: "后台无响应", retry: true });
        });
      } catch (e) {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve({ ok: false, error: e.message, retry: true });
        }
      }
    });
  }

  function clearNextTimer(video) {
    const st = nextAttempts.get(video);
    if (!st) return;
    if (st.timer) clearTimeout(st.timer);
    st.timer = null;
    nextAttempts.set(video, st);
  }

  function resetVideo(video) {
    nextHandled.delete(video);
    nextKeys.delete(video);
    nextSnapshots.delete(video);
    clearNextTimer(video);
    nextAttempts.delete(video);
  }

  function onVideoEnded(video) {
    if (!video || nextHandled.has(video)) return;
    if (captchaActive) return;
    if (!engineEnabled || !autoNext) return;

    if (video !== mainVideo()) {
      nextHandled.add(video);
      return;
    }

    // 目录显示当前视频没完成时，不把“刚加载出来就是片尾”当成看完；
    // 先点播放按钮继续播，避免又跳回同一个未完成视频。
    const currentRow = catalogCurrentRow();
    if (currentRow && !currentRow.done) {
      requestPlay("目录当前视频未完成");
      return;
    }
    if (findPlayOverlay() && !currentRow && catalogAuto) {
      requestPlay("视频停在片尾且显示播放按钮");
      return;
    }

    // 只认“最近实际在播放”的主视频，避免历史 video/隐藏视频的 ended 触发跳集
    if (!activeVideo || video !== activeVideo) {
      nextHandled.add(video);
      return;
    }

    nextSnapshots.set(video, {
      url: location.href,
      src: video.currentSrc || video.src || "",
      duration: Number(video.duration) || 0,
      catalogAnchor: null,
      at: Date.now(),
    });

    // 先记下“刚看完的是目录里的哪一项”；等待 5~10 秒后跳过它，
    // 再从目录最前面找第一个未完成视频。
    if (catalogAuto) {
      try {
        const cat = scanCatalog(false);
        if (cat.current) {
          const snap = nextSnapshots.get(video);
          snap.catalogAnchor = {
            index: cat.current.index,
            key: cat.current.code || cat.current.title,
          };
          nextSnapshots.set(video, snap);
        }
      } catch {
        // ignore
      }
    }

    // 给站点自己的自动连播/换集渲染留时间，也避免视频刚结束时的瞬时 ended 抢跑。
    // 5~10 秒随机等待，降低固定节奏感和抢跑概率。
    const delay = Math.round(5000 + Math.random() * 5000);
    scheduleNextAttempt(video, delay);
  }

  function scheduleNextAttempt(video, delay, count = true) {
    const st = nextAttempts.get(video) || {
      tries: 0,
      timer: null,
      errors: [],
    };
    if (st.timer) return;
    if (count) {
      if (st.tries >= 15) {
        failNext(
          video,
          st.lastError
            ? `${st.lastError}（重试 ${st.tries} 次）`
            : "重试次数过多（未记录到具体原因）"
        );
        return;
      }
      st.tries += 1;
    }
    st.timer = setTimeout(() => {
      st.timer = null;
      nextAttempts.set(video, st);
      attemptAutoNext(video);
    }, delay);
    nextAttempts.set(video, st);
  }

  async function attemptAutoNext(video) {
    if (!video || nextHandled.has(video)) return;
    if (captchaActive) return;
    if (!engineEnabled || !autoNext) return;

    if (findDialog()) {
      // 弹题没关，先不跳集；关掉后继续检查
      recordNextIssue(video, "弹窗未关闭，等待关闭", {
        lastButtonFound: false,
        lastFromSelector: false,
      });
      scheduleNextAttempt(video, 2000, false);
      return;
    }

    if (video !== mainVideo()) {
      nextHandled.add(video);
      return;
    }

    const currentRow = catalogCurrentRow();
    if (currentRow && !currentRow.done) {
      requestPlay("目录当前视频未完成");
      clearNextTimer(video);
      return;
    }
    if (findPlayOverlay() && !currentRow && catalogAuto) {
      requestPlay("视频停在片尾且显示播放按钮");
      clearNextTimer(video);
      return;
    }

    if (!activeVideo || video !== activeVideo) {
      nextHandled.add(video);
      return;
    }

    const snap = nextSnapshots.get(video);
    if (!snap) {
      nextHandled.add(video);
      return;
    }
    if (snap.url !== location.href) {
      nextHandled.add(video);
      return;
    }
    const currentSrc = video.currentSrc || video.src || "";
    if (snap.src !== currentSrc) {
      nextHandled.add(video);
      return;
    }

    // 真实视频必须确实 ended 且非常接近片尾，避免 ended 误触发/seek 后残留
    const duration = Number(video.duration);
    if (Number.isFinite(duration) && duration > 0) {
      if (!video.ended) return;
      if (duration - video.currentTime > 1.5) {
        nextHandled.add(video);
        return;
      }
      if (Math.abs(duration - snap.duration) > 1) {
        nextHandled.add(video);
        return;
      }
    }

    const hit = findNextButton();
    const catalogRow = findFirstUnfinishedCatalogRow(snap.catalogAnchor);
    if (hit) {
      // 内容脚本能找到就顺手记录；找不到也交给后台先 hover 再找，
      // 悬浮控制条可能在鼠标移入后才进入 DOM/变为可见。
      const st =
        nextAttempts.get(video) || { tries: 0, timer: null, errors: [] };
      st.lastButtonFound = true;
      st.lastFromSelector = !!hit.fromSelector;
      st.lastButton = hit.text;
      nextAttempts.set(video, st);
    }

    if (nextInFlight) {
      scheduleNextAttempt(video, 1200, false);
      return;
    }

    nextInFlight = true;
    const res = await requestBg({
      type: "VIDEO_ENDED",
      videoKey: nextKeyFor(video),
      url: location.href,
      buttonText: hit?.text || "",
      catalogIndex: catalogRow ? catalogRow.index : null,
      catalogKey: catalogRow ? catalogRow.code || catalogRow.title : "",
      catalogTitle: catalogRow ? catalogRow.title : "",
    });
    nextInFlight = false;

    if (res?.ok) {
      nextHandled.add(video);
      clearNextTimer(video);
      return;
    }
    if (res?.retry) {
      recordNextIssue(video, res?.error || "后台返回可重试错误", {
        lastButtonFound: res?.buttonFound === true,
        lastFromSelector: res?.fromSelector === true,
        lastButton: res?.buttonText || "",
        lastCovered: res?.covered === true,
        lastHitTop: res?.hitTop || "",
        lastDialog: !!findDialog(),
        lastHovered: res?.hovered === true,
      });
      scheduleNextAttempt(video, 2000, true);
      return;
    }

    failNext(video, res?.error || "自动下一集失败");
  }

  function watchVideos() {
    for (const video of document.querySelectorAll("video")) {
      if (watchedVideos.has(video)) continue;
      watchedVideos.add(video);
      video.addEventListener("ended", () => onVideoEnded(video));
      // 站点切到新一集/重播时，重置该 video 的自动下一集状态
      video.addEventListener("play", () => {
        if (video === mainVideo()) activeVideo = video;
        resetVideo(video);
      });
      video.addEventListener("loadedmetadata", () => resetVideo(video));
      // content script 注入时视频可能已经在播放，没有新的 play 事件
      if (video === mainVideo() && !video.paused && !video.ended) {
        activeVideo = video;
      }
    }
  }

  function kickAutoNext() {
    if (!engineEnabled || !autoNext) return;
    const video = mainVideo();
    if (video && video.ended) onVideoEnded(video);
  }

  // ---------- 目录识别 ----------
  const CATALOG_DURATION_RE = /\b(?:[0-9]{1,2}:)?[0-9]{1,2}:[0-9]{2}\b/;
  const CATALOG_FINISH_CLASS_RE =
    /(?:^|[-_\s])(?:finish|finished|complete|completed|done|watched|passed)(?:$|[-_\s])|icofinish/i;
  const CATALOG_CURRENT_CLASS_RE =
    /(?:^|[-_\s])(?:current|playing|active)(?:$|[-_\s])|current_play/i;

  function classText(el) {
    return String(el?.className || "");
  }

  function catalogText(el) {
    return (el?.textContent || "").replace(/\s+/g, " ").trim();
  }

  function catalogDuration(el) {
    const m = catalogText(el).match(CATALOG_DURATION_RE);
    return m ? m[0] : "";
  }

  function catalogCode(el) {
    const hour = el.querySelector(".hour, [class*='hour']");
    let code = (hour?.textContent || "").trim();
    if (!/^\d+(?:\.\d+)+$/.test(code)) {
      const m = catalogText(el).match(/\b\d+(?:\.\d+){1,3}\b/);
      code = m ? m[0] : "";
    }
    return code;
  }

  function catalogTitle(el) {
    const nodes = [
      el.querySelector(".catalogue_title"),
      el.querySelector("[class*='catalogue_title']"),
      el.querySelector("[class*='title']"),
      el.querySelector("a"),
      el.querySelector(".name"),
    ];
    for (const node of nodes) {
      if (!node) continue;
      const title = (node.getAttribute?.("title") || catalogText(node)).trim();
      if (title && !CATALOG_DURATION_RE.test(title) && title.length <= 200) {
        return title.slice(0, 160);
      }
    }
    const own = (el.getAttribute("title") || "").trim();
    return own && !/^点击测试$/.test(own) ? own.slice(0, 160) : "";
  }

  function catalogChapter(el) {
    const scope = el.closest("ul.list") || el.closest("[class*='list']");
    if (!scope) return "";
    const chapter = scope.querySelector("li.chapter, [class*='chapter']");
    if (!chapter) return "";
    const title = chapter.querySelector(".catalogue_title");
    return (title?.getAttribute("title") || catalogText(title) || "").slice(0, 80);
  }

  function catalogDone(el) {
    const nodes = [el, ...el.querySelectorAll("*")];
    return nodes.some((node) =>
      CATALOG_FINISH_CLASS_RE.test(classText(node))
    );
  }

  function catalogCurrent(el) {
    return CATALOG_CURRENT_CLASS_RE.test(classText(el));
  }

  function catalogProgress(el) {
    const p = el.querySelector(".progress-num, [class*='progress-num']");
    const ptext = p ? catalogText(p) : "";
    let m = ptext.match(/(\d{1,3})\s*%/);
    if (m) return Math.max(0, Math.min(100, Number(m[1])));

    const bar = el.querySelector("[role='progressbar'], [class*='progress']");
    if (bar) {
      const v = Number(bar.getAttribute("aria-valuenow"));
      if (Number.isFinite(v)) return Math.max(0, Math.min(100, v));
      m = catalogText(bar).match(/(\d{1,3})\s*%/);
      if (m) return Math.max(0, Math.min(100, Number(m[1])));
    }

    // 有些目录直接把百分比写在行文本里
    m = catalogText(el).match(/(\d{1,3})\s*%/);
    return m ? Math.max(0, Math.min(100, Number(m[1]))) : 0;
  }

  function catalogRowInfo(el, index) {
    const title = catalogTitle(el);
    const duration = catalogDuration(el);
    if (!title) return null;
    const progress = catalogProgress(el);
    return {
      index,
      code: catalogCode(el),
      title,
      chapter: catalogChapter(el),
      duration,
      done: catalogDone(el) || progress >= 100,
      current: catalogCurrent(el),
      progress,
    };
  }

  function catalogCandidates() {
    if (catalogSelector) {
      const selected = safeQueryAll(catalogSelector);
      if (selected.length) return selected;
    }
    const explicit = [
      ...document.querySelectorAll(
        "li.video, li[class*='video'], [class*='video-item'], [class*='lesson-item']"
      ),
    ];
    if (explicit.length) return explicit;
    return [
      ...document.querySelectorAll(
        "li, [role='treeitem'], [class*='catalog'] li, [class*='chapter'] li, [class*='list'] li, a"
      ),
    ];
  }

  function scanCatalog(withElements = false) {
    const raw = catalogCandidates().filter((el) => {
      if (!catalogTitle(el)) return false;
      if (catalogDuration(el)) return true;
      // 用户显式指定了目录行选择器时，允许没有时长的站点
      if (!catalogSelector) return false;
      try {
        return el.matches(catalogSelector);
      } catch {
        return false;
      }
    });
    // 去掉包含其他目录行的父节点，避免整章/整个列表被当成一行
    const leaf = raw.filter(
      (el) => !raw.some((other) => other !== el && el.contains(other))
    );
    const seen = new Set();
    const rows = [];
    for (const el of leaf) {
      if (seen.has(el)) continue;
      seen.add(el);
      const row = catalogRowInfo(el, rows.length);
      if (!row) continue;
      if (withElements) row.el = el;
      rows.push(row);
    }

    const currentIndex = rows.findIndex((row) => row.current);
    let nextIndex = -1;
    if (currentIndex >= 0) {
      for (let i = currentIndex + 1; i < rows.length; i++) {
        if (!rows[i].done) {
          nextIndex = i;
          break;
        }
      }
    }
    const current = currentIndex >= 0 ? rows[currentIndex] : null;
    const next = nextIndex >= 0 ? rows[nextIndex] : null;

    return {
      rows,
      total: rows.length,
      done: rows.filter((row) => row.done).length,
      currentIndex,
      current: current
        ? { index: current.index, code: current.code, title: current.title }
        : null,
      next: next
        ? { index: next.index, code: next.code, title: next.title }
        : null,
      selector: catalogSelector,
      at: Date.now(),
    };
  }

  function findFirstUnfinishedCatalogRow(anchor = null) {
    if (!catalogAuto) return null;
    const cat = scanCatalog(false);

    // 跳过刚看完的当前项，然后在整份目录里从最前面开始找未完成项。
    let skip = -1;
    if (anchor) {
      if (anchor.key) {
        const byKey = cat.rows.findIndex(
          (r) =>
            r.code === anchor.key ||
            r.title === anchor.key ||
            `${r.code}|${r.title}` === anchor.key
        );
        if (byKey >= 0) skip = byKey;
      }
      if (skip < 0 && Number.isInteger(anchor.index) && cat.rows[anchor.index]) {
        skip = anchor.index;
      }
    }
    if (skip < 0) skip = cat.currentIndex;

    for (let i = 0; i < cat.rows.length; i++) {
      if (i === skip) continue;
      if (!cat.rows[i].done) return cat.rows[i];
    }
    return null;
  }

  // ---------- 网易易盾点选验证码 ----------
  let captchaCooldownUntil = 0;

  function yidunModal() {
    const modals = [...document.querySelectorAll(".yidun_modal")];
    return modals.find((el) => visible(el)) || null;
  }

  function yidunState() {
    const modal = yidunModal();
    if (!modal) return { found: false, viewport: vp() };
    const promptEl = modal.querySelector(
      ".yidun_tips__text, .yidun-tips__text, .yidun_tips__content, .yidun-tips__content"
    );
    const prompt = (promptEl?.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    const tiles = [...modal.querySelectorAll(".yidun_inference")]
      .map((el) => rectOf(el))
      .filter(Boolean)
      .map((rect, i) => ({ index: i + 1, rect }));
    const modalRect = rectOf(modal);
    if (!prompt || !modalRect || tiles.length < 2) {
      return { found: false, viewport: vp() };
    }
    return {
      found: true,
      prompt,
      modal: modalRect,
      tiles,
      refresh: rectOf(modal.querySelector(".yidun_refresh")),
      viewport: vp(),
      signature: `${prompt}|${tiles
        .map((t) => `${t.index}:${Math.round(t.rect.x)},${Math.round(t.rect.y)}`)
        .join("|")}`,
      at: Date.now(),
    };
  }

  function pauseForCaptcha() {
    const video = mainVideo();
    if (video && !video.paused) {
      try {
        video.pause();
      } catch {
        // ignore
      }
    }
  }

  function resumeAfterCaptcha() {
    if (!autoResume || findDialog()) return;
    const video = mainVideo();
    if (!video || video.ended) return;
    try {
      const p = video.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {
      // ignore
    }
  }

  async function annotateYidun(msg) {
    if (!msg?.image || !msg.modal || !Array.isArray(msg.tiles)) return null;
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const scale = img.naturalWidth / Math.max(1, msg.viewport?.w || img.naturalWidth);
          const m = msg.modal;
          const sx = Math.max(0, Math.round(m.x * scale));
          const sy = Math.max(0, Math.round(m.y * scale));
          const sw = Math.max(1, Math.round(m.w * scale));
          const sh = Math.max(1, Math.round(m.h * scale));
          const cw = Math.min(sw, img.naturalWidth - sx);
          const ch = Math.min(sh, img.naturalHeight - sy);
          if (cw < 2 || ch < 2) {
            resolve(null);
            return;
          }
          const canvas = document.createElement("canvas");
          canvas.width = cw;
          canvas.height = ch;
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            resolve(null);
            return;
          }
          ctx.drawImage(img, sx, sy, cw, ch, 0, 0, cw, ch);

          const badge = Math.max(18, Math.round(cw / 18));
          const line = Math.max(2, Math.round(cw / 220));
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.font = `bold ${badge}px sans-serif`;
          for (const tile of msg.tiles) {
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
          resolve({
            image: canvas.toDataURL("image/jpeg", 0.9),
            width: cw,
            height: ch,
          });
        } catch {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = msg.image;
    });
  }

  async function checkYidun() {
    if (!captchaAuto || !engineEnabled || captchaBusy) return;
    const st = yidunState();
    if (!st.found) {
      if (captchaActive) {
        captchaActive = false;
        captchaSent = false;
        captchaActiveAt = 0;
        captchaCooldownUntil = 0;
        if (!findDialog()) stopKeepalive();
        resumeAfterCaptcha();
      }
      return;
    }
    if (captchaActive || Date.now() < captchaCooldownUntil) {
      // 后台如果中途被回收，避免视频永久停在这里
      if (captchaActive && Date.now() - captchaActiveAt > 90000) {
        captchaActive = false;
        captchaSent = false;
        captchaCooldownUntil = Date.now() + 15000;
      }
      return;
    }

    captchaActive = true;
    captchaSent = true;
    captchaActiveAt = Date.now();
    startKeepalive();
    pauseForCaptcha();
    captchaBusy = true;
    try {
      const res = await requestBg({ type: "YIDUN_FOUND", ...st });
      if (!res?.ok) {
        captchaActive = false;
        captchaSent = false;
        captchaCooldownUntil = Date.now() + 15000;
      }
    } catch {
      // 后台会发 YIDUN_DONE；失败则冷却后允许重试
      captchaActive = false;
      captchaSent = false;
      captchaCooldownUntil = Date.now() + 15000;
    } finally {
      captchaBusy = false;
    }
  }

  function finishYidun(msg) {
    captchaActive = false;
    captchaSent = false;
    captchaActiveAt = 0;
    if (!findDialog()) stopKeepalive();
    if (msg?.ok) {
      captchaCooldownUntil = Date.now() + 5000;
      resumeAfterCaptcha();
    } else {
      // 避免失败后每一轮都重复发请求/截图
      captchaCooldownUntil = Date.now() + 5 * 60 * 1000;
    }
  }

  // ---------- 作业/考试批量答题 ----------
  function visibleDeep(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    let cur = el;
    while (cur) {
      const cs = getComputedStyle(cur);
      if (
        cs.display === "none" ||
        cs.visibility === "hidden" ||
        cs.opacity === "0"
      ) {
        return false;
      }
      cur = cur.parentElement;
    }
    return true;
  }

  function textOfEl(el) {
    return (el?.textContent || "").replace(/\s+/g, " ").trim();
  }

  function examResultState() {
    const score = document.querySelector(
      ".answerCard_score, .scoreDetail, .scoreTipBox"
    );
    if (!score || !visibleDeep(score)) return null;
    const title =
      textOfEl(
        document.querySelector(
          ".tit_operate_box .titleLength, .examPaper_box h1, .course_name"
        )
      ) || document.title;
    return {
      kind: "result",
      title,
      score: textOfEl(score).slice(0, 80),
      viewport: vp(),
    };
  }

  function examPaperState() {
    const subjects = [...document.querySelectorAll(".examPaper_subject")];
    if (!subjects.length) return null;
    const currentIndex = subjects.findIndex((s) => visibleDeep(s));
    if (currentIndex < 0) return null;
    const subject = subjects[currentIndex];
    const typeText = textOfEl(subject.querySelector(".subject_type"));
    const type = /多选/.test(typeText)
      ? "multi"
      : /判断/.test(typeText)
        ? "judge"
        : "single";

    let stem = textOfEl(subject.querySelector(".subject_describe"));
    if (!stem) {
      const clone = subject.querySelector(".subject_stem")?.cloneNode(true);
      if (clone) {
        clone
          .querySelectorAll(".subject_type_describe, .images-wrap, input")
          .forEach((n) => n.remove());
        stem = textOfEl(clone);
      }
    }

    const options = [...subject.querySelectorAll(".subject_node .nodeLab")]
      .map((lab) => {
        const letterEl = lab.querySelector(".ABCase, .mr10");
        const m = textOfEl(letterEl).match(/[A-Z]/i);
        const letter = m ? m[0].toUpperCase() : "";
        const text = textOfEl(
          lab.querySelector(".node_detail, .examquestions-answer")
        );
        const input = lab.querySelector('input[type="radio"], input[type="checkbox"]');
        const flags = [...lab.querySelectorAll(".flagChecked")];
        const imageSelected =
          flags.length >= 2 &&
          (flags[0].style.display === "none" ||
            getComputedStyle(flags[0]).display === "none") &&
          flags[1].style.display !== "none" &&
          getComputedStyle(flags[1]).display !== "none";
        const classSelected =
          !!lab.querySelector(".onChecked") || lab.classList.contains("onChecked");
        const target =
          lab.querySelector(".label .fl") ||
          lab.querySelector(".label") ||
          lab;
        return {
          letter,
          text,
          selected: !!input?.checked || imageSelected || classSelected,
          rect: rectOf(target),
        };
      })
      .filter((o) => o.letter && o.rect);

    const title =
      textOfEl(
        document.querySelector(
          ".tit_operate_box .titleLength, .examPaper_box h1, .course_name"
        )
      ) || document.title;
    const numberText = textOfEl(
      subject.querySelector(".subject_num, .subject_num span")
    );
    const number = Number((numberText.match(/\d+/) || [])[0] || currentIndex + 1);

    const buttons = [...document.querySelectorAll(".switch-btn-box button")].filter(
      visibleDeep
    );
    const nextButton = buttons.find((b) => /下一题/.test(textOfEl(b))) || null;
    const prevButton = buttons.find((b) => /上一题/.test(textOfEl(b))) || null;
    const submitButton =
      [...document.querySelectorAll(".btnStyleXSumit, button")].find(
        (b) => visibleDeep(b) && /提交作业|提交试卷|交卷/.test(textOfEl(b))
      ) || null;

    const dialogButtons = [
      ...document.querySelectorAll(
        ".el-message-box__btns button, .dialog-wrapper button, .el-dialog__footer button"
      ),
    ]
      .filter(visibleDeep)
      .map((b) => ({ text: textOfEl(b), rect: rectOf(b) }))
      .filter((b) => b.rect);

    return {
      kind: "paper",
      title,
      total: subjects.length,
      index: currentIndex,
      number,
      type,
      stem,
      options,
      next: nextButton
        ? { text: textOfEl(nextButton), rect: rectOf(nextButton) }
        : null,
      prev: prevButton
        ? { text: textOfEl(prevButton), rect: rectOf(prevButton) }
        : null,
      submit: submitButton
        ? { text: textOfEl(submitButton), rect: rectOf(submitButton) }
        : null,
      dialogButtons,
      viewport: vp(),
    };
  }

  function examListState() {
    const wraps = [...document.querySelectorAll(".examItemWrap")];
    if (!wraps.length) return null;
    const entries = wraps
      .map((wrap, index) => {
        const title =
          textOfEl(wrap.querySelector(".examTit .name")) ||
          textOfEl(wrap.querySelector(".examTit")) ||
          textOfEl(wrap.querySelector(".course_ewname")) ||
          textOfEl(wrap).slice(0, 100);
        const button = wrap.querySelector(".jobExamComBtn");
        const status = textOfEl(button);
        return {
          index,
          title,
          status,
          canStart: !!button && /开始答题|继续答题/.test(status) && visibleDeep(button),
          rect: rectOf(button),
        };
      })
      .filter((e) => e.title);
    return {
      kind: "list",
      entries,
      startable: entries.filter((e) => e.canStart),
      viewport: vp(),
    };
  }

  function examState() {
    const result = examResultState();
    if (result) return result;
    const paper = examPaperState();
    if (paper) return paper;
    const list = examListState();
    if (list) return list;
    return { kind: "other", viewport: vp() };
  }

  function currentExamOption(letter) {
    const subjects = [...document.querySelectorAll(".examPaper_subject")];
    const subject = subjects.find((s) => visibleDeep(s));
    if (!subject) return null;
    for (const lab of subject.querySelectorAll(".subject_node .nodeLab")) {
      const m = textOfEl(lab.querySelector(".ABCase, .mr10")).match(/[A-Z]/i);
      if (m && m[0].toUpperCase() === letter) {
        return (
          lab.querySelector(".label .fl") ||
          lab.querySelector(".label") ||
          lab
        );
      }
    }
    return null;
  }

  function findExamButton(re) {
    const candidates = [
      ...document.querySelectorAll(
        ".switch-btn-box button, .btnStyleXSumit, .el-message-box__btns button, .dialog-wrapper button, .el-dialog__footer button"
      ),
    ];
    return candidates.find((b) => visibleDeep(b) && re.test(textOfEl(b))) || null;
  }

  /** 提交后的“确定”必须优先找确认框，不能又点到页面右上角“提交作业” */
  function findExamConfirmButton() {
    const candidates = [
      ...document.querySelectorAll(
        ".el-message-box__btns .el-button--primary, .el-message-box__btns button, .el-dialog__footer .el-button--primary, .dialog-wrapper .primary-btn, .el-dialog__footer button, .dialog-wrapper button"
      ),
    ];
    return (
      candidates.find(
        (b) =>
          visibleDeep(b) && /确定|确认|提交|是$|继续/.test(textOfEl(b))
      ) || findExamButton(/确定|确认|提交|是$|继续/)
    );
  }

  async function prepareExam(msg) {
    const target = msg.target;
    if (target === "examEntry") {
      const list = examListState();
      const idx = Number(msg.index);
      const entry = list?.entries?.find((e) => e.index === idx);
      const btn = entry?.canStart
        ? document.querySelectorAll(".examItemWrap")[idx]?.querySelector(
            ".jobExamComBtn"
          )
        : null;
      if (!btn) return { rect: null, viewport: vp(), found: false };
      return {
        rect: rectOf(btn),
        viewport: vp(),
        found: true,
        text: entry.title,
        ...hitTest(btn),
      };
    }

    if (target === "examOption") {
      const el = currentExamOption(String(msg.letter || "").toUpperCase());
      if (!el) return { rect: null, viewport: vp(), found: false };
      return {
        rect: rectOf(el),
        viewport: vp(),
        found: true,
        ...hitTest(el),
      };
    }

    if (target === "examNext") {
      const btn = findExamButton(/下一题/);
      if (!btn) return { rect: null, viewport: vp(), found: false };
      return {
        rect: rectOf(btn),
        viewport: vp(),
        found: true,
        text: textOfEl(btn),
        ...hitTest(btn),
      };
    }

    if (target === "examSubmit") {
      const btn = findExamButton(/提交作业|提交试卷|交卷/);
      if (!btn) return { rect: null, viewport: vp(), found: false };
      return {
        rect: rectOf(btn),
        viewport: vp(),
        found: true,
        text: textOfEl(btn),
        ...hitTest(btn),
      };
    }

    if (target === "examConfirm") {
      const btn = findExamConfirmButton();
      if (!btn) return { rect: null, viewport: vp(), found: false };
      return {
        rect: rectOf(btn),
        viewport: vp(),
        found: true,
        text: textOfEl(btn),
        ...hitTest(btn),
      };
    }

    return null;
  }

  const PERIODIC_CHECK_MS = 10 * 60 * 1000;
  let periodicInFlight = false;

  /**
   * 每 10 分钟综合检查一次：
   * - 视频时长/当前时长；
   * - 目录中当前项的完成状态（目录权重更高）。
   * 只要综合判断完成，就走目录优先的播放逻辑。
   */
  async function periodicCompletenessCheck() {
    if (!engineEnabled || !autoNext || periodicInFlight) return;
    if (captchaActive) return;
    if (findDialog()) return;

    const video = mainVideo();
    if (!video || video !== activeVideo) return;
    if (nextHandled.has(video) || nextInFlight) return;
    if (nextAttempts.get(video)?.timer) return;

    const cat = scanCatalog(false);
    const currentRow =
      cat.currentIndex >= 0 ? cat.rows[cat.currentIndex] : null;

    const duration = Number(video.duration);
    const nearEnd =
      Number.isFinite(duration) &&
      duration > 0 &&
      video.currentTime > 0 &&
      duration - video.currentTime <= 3;
    const videoDone = !!video.ended || nearEnd;

    // 目录里找不到当前项时，播放按钮说明视频只是停在片尾，不是完成。
    if (!currentRow && findPlayOverlay() && catalogAuto) {
      requestPlay("10 分钟检查：片尾播放按钮");
      return;
    }

    // 目录里有当前项时，以目录的完成状态为准，视频时长只作兜底。
    const complete = currentRow ? currentRow.done : videoDone;
    if (!complete) return;

    const anchor = currentRow
      ? {
          index: currentRow.index,
          key: currentRow.code || currentRow.title,
        }
      : null;
    const target = currentRow
      ? findFirstUnfinishedCatalogRow(anchor)
      : null;

    periodicInFlight = true;
    try {
      const res = await requestBg({
        type: "VIDEO_ENDED",
        videoKey: nextKeyFor(video),
        url: location.href,
        catalogIndex: target ? target.index : null,
        catalogKey: target ? target.code || target.title : "",
        catalogTitle: target ? target.title : "",
        periodic: true,
      });
      if (res?.ok) {
        nextHandled.add(video);
        clearNextTimer(video);
      }
    } catch {
      // 下一轮 10 分钟检查再试
    } finally {
      periodicInFlight = false;
    }
  }

  function typeOf(dlg) {
    const label = (dlg.querySelector(".title-tit")?.textContent || "").trim();
    if (/判断/.test(label)) return "judge";
    if (/多选|多项/.test(label)) return "multi";
    if (/单选|单项/.test(label)) return "single";
    const count = dlg.querySelectorAll("ul.topic-list > li.topic-item").length;
    return count > 2 ? "single" : "judge";
  }

  function questionText(dlg) {
    const title = dlg.querySelector(".topic-title");
    if (!title) return "";
    const clone = title.cloneNode(true);
    clone.querySelectorAll(".title-tit, .right, .wrong").forEach((n) => n.remove());
    for (const node of [...clone.querySelectorAll("span")]) {
      const t = (node.textContent || "").replace(/\s+/g, "").trim();
      if (t === "正确" || t === "错误") node.remove();
    }
    return (clone.textContent || "")
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function selectionInfo(li, textEl) {
    let svgSelected = false;
    let classSelected = false;

    const use = li.querySelector("svg use");
    if (use) {
      const href =
        use.getAttribute("href") ||
        use.getAttribute("xlink:href") ||
        (use.getAttributeNS &&
          use.getAttributeNS("http://www.w3.org/1999/xlink", "href")) ||
        "";
      if (/xuanzhong/i.test(href)) svgSelected = true;
    }

    // 有些站点判题后会把正确项也加上 .active；所以 class 只作为兜底，
    // 只要页面上存在“已选中”图标（xuanzhong），就以图标为准。
    if (li.classList.contains("active")) classSelected = true;
    if (textEl && textEl.classList.contains("active")) classSelected = true;
    const letterEl = li.querySelector(".topic-option-item");
    if (letterEl && letterEl.classList.contains("active")) classSelected = true;
    const iconEl = li.querySelector(".topic-option");
    if (iconEl && iconEl.classList.contains("active")) classSelected = true;

    return { svgSelected, classSelected };
  }

  function optionsOf(dlg) {
    const items = [...dlg.querySelectorAll("ul.topic-list > li.topic-item")].map(
      (li) => {
        const letterEl = li.querySelector(".topic-option-item");
        const textEl = li.querySelector(".item-topic");
        const match = (letterEl?.textContent || "").toUpperCase().match(/[A-Z]/);
        const letter = match ? match[0] : "";
        const text = (textEl?.textContent || "")
          .replace(/\u00a0/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        const info = selectionInfo(li, textEl);
        return {
          letter,
          text,
          ...info,
          rect: rectOf(li),
        };
      }
    );

    // 优先使用 radio 图标作为选中态，避免把“正确答案高亮”误当成“已选择”
    const useSvgSelection = items.some((o) => o.svgSelected);
    return items
      .filter((o) => o.letter)
      .map((o) => ({
        letter: o.letter,
        text: o.text,
        selected: useSvgSelection ? o.svgSelected : o.classSelected,
        selectedBy: useSvgSelection
          ? o.svgSelected
            ? "svg"
            : ""
          : o.classSelected
            ? "class"
            : "",
        rect: o.rect,
      }));
  }

  function optionElement(dlg, letter) {
    const items = dlg.querySelectorAll("ul.topic-list > li.topic-item");
    for (const li of items) {
      const match = (li.querySelector(".topic-option-item")?.textContent || "")
        .toUpperCase()
        .match(/[A-Z]/);
      if (match && match[0] === letter) return li;
    }
    return null;
  }

  function parseLetters(text) {
    const s = String(text || "").replace(/[Ａ-Ｚ]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) - 0xfee0)
    );
    return [...new Set((s.match(/[A-Z]/g) || []).map((c) => c.toUpperCase()))];
  }

  function findClose(dlg) {
    const els = [
      ...dlg.querySelectorAll(
        ".el-dialog__footer .btn, .el-dialog__footer button"
      ),
    ];
    return els.find((el) => /关闭/.test((el.textContent || "").trim())) || null;
  }

  function findCloseX(dlg) {
    return dlg.querySelector(".el-dialog__headerbtn");
  }

  function findSubmit(dlg) {
    const els = [...dlg.querySelectorAll("button, .btn")];
    return (
      els.find((el) => {
        const t = (el.textContent || "").trim();
        return /提交|确定|确认/.test(t) && !/关闭/.test(t);
      }) || null
    );
  }

  /** 调试用：给弹窗和选项画 3 秒描边，确认选择器/落点 */
  function highlight() {
    const dlg = findDialog();
    if (!dlg) return false;
    const targets = [
      dlg,
      ...dlg.querySelectorAll("ul.topic-list > li.topic-item"),
    ];
    const prevOutline = targets.map((el) => el.style.outline);
    const prevOffset = targets.map((el) => el.style.outlineOffset);
    targets.forEach((el, i) => {
      el.style.outline = i === 0 ? "3px solid #ef4444" : "2px dashed #38bdf8";
      el.style.outlineOffset = "2px";
    });
    setTimeout(() => {
      targets.forEach((el, i) => {
        el.style.outline = prevOutline[i];
        el.style.outlineOffset = prevOffset[i];
      });
    }, 3000);
    return true;
  }

  function scan() {
    const dlg = findDialog();
    if (!dlg) return null;

    const type = typeOf(dlg);
    const question = questionText(dlg);
    const options = optionsOf(dlg);

    const answerEl = dlg.querySelector(".answer");
    const answerText = (answerEl?.textContent || "").trim();
    const right = dlg.querySelector(".topic-title .right, .topic-title.right");
    const wrong = dlg.querySelector(".topic-title .wrong, .topic-title.wrong");
    const rightVisible = !!right && visible(right);
    const wrongVisible = !!wrong && visible(wrong);

    // 判断题有些站点只加 .right/.wrong，不生成 .answer；
    // 这种情况也必须算“已判题”，否则会误报“点击后没有触发判题”。
    const answered =
      (!!answerEl && answerText.length > 0) || rightVisible || wrongVisible;

    const validLetters = new Set(options.map((o) => o.letter));
    let correctLetters = answered
      ? parseLetters(answerText.replace(/正确答案|答案/g, "")).filter((l) =>
          validLetters.has(l)
        )
      : null;

    if (
      answered &&
      (!correctLetters || correctLetters.length === 0) &&
      (rightVisible || wrongVisible)
    ) {
      const selectedLetters = options
        .filter((o) => o.selected)
        .map((o) => o.letter);
      if (rightVisible && selectedLetters.length) {
        correctLetters = selectedLetters;
      } else if (
        wrongVisible &&
        type === "judge" &&
        options.length === 2 &&
        selectedLetters.length === 1
      ) {
        // 判断题只有两个选项：选错时，另一个就是正确答案
        correctLetters = options
          .map((o) => o.letter)
          .filter((l) => !selectedLetters.includes(l));
      }
    }

    const video = document.querySelector("video");
    const page = video
      ? {
          hasVideo: true,
          paused: !!video.paused,
          muted: !!video.muted,
          ended: !!video.ended,
          time: Math.round((video.currentTime || 0) * 10) / 10,
        }
      : { hasVideo: false };

    const state = {
      type,
      question,
      options,
      answered,
      answerText,
      correctLetters,
      feedback: rightVisible ? "right" : wrongVisible ? "wrong" : null,
      closeRect: rectOf(findClose(dlg)),
      closeXRect: rectOf(findCloseX(dlg)),
      submitRect: rectOf(findSubmit(dlg)),
      viewport: vp(),
      page,
      autoResume,
      titleHasImage: !!dlg.querySelector(".topic-title img"),
      url: location.href,
    };
    state.signature = fnv1a(
      [
        type,
        question,
        options.map((o) => `${o.letter}:${o.text}`).join("|"),
      ].join("||")
    );
    return state;
  }

  function sendBg(msg) {
    try {
      chrome.runtime.sendMessage(msg, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // SW 暂时不可达，忽略
    }
  }

  // ---------- SW 保活 ----------
  let port = null;
  let pingTimer = null;

  function startKeepalive() {
    if (port) return;
    try {
      port = chrome.runtime.connect({ name: "keepalive" });
    } catch {
      port = null;
      return;
    }
    port.onDisconnect.addListener(() => {
      port = null;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
    });
    pingTimer = setInterval(() => {
      try {
        port?.postMessage({ t: Date.now() });
      } catch {
        // ignore
      }
    }, 8000);
  }

  function stopKeepalive() {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
    try {
      port?.disconnect();
    } catch {
      // ignore
    }
    port = null;
  }

  // ---------- 弹窗监控 ----------
  let opened = false;
  let lastSig = null;
  let lastSentAt = 0;
  let checkTimer = null;

  function scheduleCheck(delay = 350) {
    if (checkTimer) clearTimeout(checkTimer);
    checkTimer = setTimeout(check, delay);
  }

  function check() {
    if (captchaActive) return;
    const state = scan();
    if (state) {
      startKeepalive();
      const changed = !opened || state.signature !== lastSig;
      const stale = Date.now() - lastSentAt > 30000;
      if (changed || stale) {
        opened = true;
        lastSig = state.signature;
        lastSentAt = Date.now();
        sendBg({ type: "DIALOG_APPEARED", state });
      }
    } else if (opened) {
      opened = false;
      lastSig = null;
      lastSentAt = 0;
      stopKeepalive();
      sendBg({ type: "DIALOG_CLOSED" });
    }
  }

  try {
    const mo = new MutationObserver(() => scheduleCheck());
    mo.observe(document.documentElement, { childList: true, subtree: true });
  } catch {
    // ignore
  }

  // MutationObserver 用防抖；这个 2.5s 定时器直接执行 check，
  // 避免页面持续高频改动时防抖被饿死、弹窗迟迟发现不了。
  setInterval(check, 2500);
  document.addEventListener("visibilitychange", check);
  window.addEventListener("focus", check);

  // ---------- 消息接口 ----------
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return;

    if (msg.type === "PING") {
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "SCAN") {
      let state = null;
      try {
        state = scan();
      } catch {
        state = null;
      }
      sendResponse({ state });
      return;
    }

    if (msg.type === "PREPARE") {
      prepare(msg)
        .then((r) => sendResponse(r))
        .catch(() => sendResponse({ rect: null, viewport: vp() }));
      return true;
    }

    if (msg.type === "HIGHLIGHT") {
      sendResponse({ ok: highlight() });
      return;
    }

    if (msg.type === "GET_CATALOG") {
      try {
        sendResponse({ ok: true, catalog: scanCatalog(false) });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
      return;
    }

    if (msg.type === "YIDUN_SCAN") {
      try {
        sendResponse({ ok: true, state: yidunState() });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
      return;
    }

    if (msg.type === "YIDUN_ANNOTATE") {
      annotateYidun(msg)
        .then((out) => sendResponse(out || { image: "" }))
        .catch(() => sendResponse({ image: "" }));
      return true;
    }

    if (msg.type === "YIDUN_DONE") {
      finishYidun(msg);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "EXAM_SCAN") {
      try {
        startKeepalive();
        sendResponse({ ok: true, state: examState() });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
      return;
    }

    if (msg.type === "PROBE_NEXT") {
      try {
        const hit = findNextButton();
        sendResponse({
          found: !!hit,
          text: hit?.text || "",
          fromSelector: !!hit?.fromSelector,
          rect: hit ? rectOf(hit.el) : null,
          ...(hit ? hitTest(hit.el) : {}),
        });
      } catch {
        sendResponse({ found: false, text: "", rect: null });
      }
      return;
    }
  });

  async function prepare(msg) {
    if (msg.target === "video") {
      const video = mainVideo();
      if (!video) return { rect: null, viewport: vp(), found: false };
      return { rect: rectOf(video), viewport: vp(), found: true };
    }

    if (msg.target === "play") {
      const button = findPlayOverlay();
      if (!button) return { rect: null, viewport: vp(), found: false };
      return {
        rect: rectOf(button),
        viewport: vp(),
        found: true,
        ...hitTest(button),
      };
    }

    if (msg.target === "catalog") {
      const cat = scanCatalog(true);
      const index = Number(msg.index);
      let row =
        Number.isInteger(index) && index >= 0 ? cat.rows[index] : null;
      if (!row && msg.key) {
        row = cat.rows.find(
          (r) =>
            r.code === msg.key ||
            r.title === msg.key ||
            `${r.code}|${r.title}` === msg.key
        );
      }
      if (!row || !row.el) {
        return { rect: null, viewport: vp(), found: false };
      }

      // 优先点标题文字：多数目录的行点击和标题点击都能冒泡到同一处理函数，
      // 比点整行中心更不容易落到空白/其他控件上。
      const clickEl =
        row.el.querySelector(
          ".catalogue_title, a, [class*='catalogue_title'], [class*='title'], .name"
        ) || row.el;

      let r = clickEl.getBoundingClientRect();
      if (
        r.top < 70 ||
        r.left < 10 ||
        r.bottom > window.innerHeight - 30 ||
        r.right > window.innerWidth - 10
      ) {
        try {
          row.el.scrollIntoView({
            block: "center",
            inline: "center",
            behavior: "auto",
          });
        } catch {
          // ignore
        }
        await sleep(260);
        r = clickEl.getBoundingClientRect();
      }
      return {
        rect: rectOf(clickEl),
        viewport: vp(),
        found: true,
        text: row.title,
        code: row.code,
        ...hitTest(clickEl),
      };
    }

    if (msg.target === "next") {
      const hit = findNextButton();
      if (!hit) return { rect: null, viewport: vp(), found: false };

      let r = hit.el.getBoundingClientRect();
      if (
        r.top < 70 ||
        r.left < 10 ||
        r.bottom > window.innerHeight - 30 ||
        r.right > window.innerWidth - 10
      ) {
        try {
          hit.el.scrollIntoView({
            block: "center",
            inline: "center",
            behavior: "auto",
          });
        } catch {
          // ignore
        }
        await sleep(260);
        r = hit.el.getBoundingClientRect();
      }
      return {
        rect: rectOf(hit.el),
        viewport: vp(),
        found: true,
        text: hit.text,
        fromSelector: hit.fromSelector,
        ...hitTest(hit.el),
      };
    }

    if (String(msg.target || "").startsWith("exam")) {
      return await prepareExam(msg);
    }

    const dlg = findDialog();
    if (!dlg) return { rect: null, viewport: vp() };

    if (msg.target === "option") {
      const letter = String(msg.letter || "").toUpperCase();
      const li = optionElement(dlg, letter);
      if (!li) return { rect: null, viewport: vp() };

      let r = li.getBoundingClientRect();
      if (
        r.top < 70 ||
        r.left < 10 ||
        r.bottom > window.innerHeight - 30 ||
        r.right > window.innerWidth - 10
      ) {
        try {
          li.scrollIntoView({
            block: "center",
            inline: "center",
            behavior: "auto",
          });
        } catch {
          // ignore
        }
        await sleep(400);
        r = li.getBoundingClientRect();
      }

      // 优先点 radio 图标（很多站点只在这里绑点击），再依次尝试文字、
      // 字母和整行；每一轮都由后台确认选中态，避免整行中心落到错误位置。
      const targets = [];
      for (const [kind, node] of [
        ["icon", li.querySelector(".topic-option")],
        ["text", li.querySelector(".item-topic")],
        ["letter", li.querySelector(".topic-option-item")],
        ["li", li],
      ]) {
        if (!node) continue;
        const rect = rectOf(node);
        if (rect) targets.push({ kind, rect });
      }
      return {
        rect: rectOf(li),
        viewport: vp(),
        letter,
        targets,
      };
    }

    let el = null;
    const target = msg.target;
    if (target === "close") el = findClose(dlg);
    else if (target === "closeX") el = findCloseX(dlg);
    else if (target === "submit") el = findSubmit(dlg);

    if (!el) return { rect: null, viewport: vp() };

    let r = el.getBoundingClientRect();
    if (
      r.top < 70 ||
      r.left < 10 ||
      r.bottom > window.innerHeight - 30 ||
      r.right > window.innerWidth - 10
    ) {
      try {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "auto" });
      } catch {
        // ignore
      }
      await sleep(260);
      r = el.getBoundingClientRect();
    }

    return { rect: rectOf(el), viewport: vp() };
  }

  // ---------- 视频保活 / 自动下一集监控 ----------
  watchVideos();
  setInterval(() => {
    watchVideos();
    checkYidun();
    const video = mainVideo();
    if (
      video &&
      video.ended &&
      Number.isFinite(video.duration) &&
      video.duration > 0 &&
      video.currentTime > 0
    ) {
      onVideoEnded(video);
    }
  }, 2000);

  // 每 10 分钟综合检查一次，防止 ended 事件漏触发/目录状态晚更新
  setInterval(periodicCompletenessCheck, PERIODIC_CHECK_MS);

  setInterval(() => {
    if (!autoResume) return;
    if (captchaActive) return;
    if (findDialog()) return; // 弹窗期间不抢播放
    const video = mainVideo();
    if (!video) return;
    if (catalogAuto && findPlayOverlay() && video.paused) {
      const currentRow = catalogCurrentRow();
      if (!currentRow || !currentRow.done) {
        requestPlay("自动恢复：播放按钮");
        return;
      }
    }
    if (video.ended) return;
    if (!video.currentSrc && !video.src) return;
    if (!video.paused) return;

    const p = video.play();
    if (p && typeof p.catch === "function") {
      p.catch(() => {
        // 自动播放被拦：静音后再试一次
        if (!video.muted) {
          video.muted = true;
          video.play().catch(() => {});
        }
      });
    }
  }, 4000);
})();
