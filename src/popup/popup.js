const $ = (id) => document.getElementById(id);
let tab = null;

const TYPE_NAME = {
  single: "单选题",
  multi: "多选题",
  judge: "判断题",
};

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => {
    if (c === "&") return "&amp;";
    if (c === "<") return "&lt;";
    if (c === ">") return "&gt;";
    if (c === '"') return "&quot;";
    return "&#39;";
  });
}

function setMsg(text, isError = false) {
  $("msg").textContent = text || "";
  $("msg").classList.toggle("error", !!isError);
}

function renderEnabled(enabled) {
  $("enabled").checked = !!enabled;
  $("enabledHint").textContent = enabled
    ? "后台运行中 · 关闭弹窗/设置页不影响"
    : "已停用 · 不再处理新弹题（页面检测仍在）";
}

function patternFromUrl(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.protocol}//${u.hostname.toLowerCase()}/*`;
  } catch {
    return null;
  }
}

async function refresh() {
  let res;
  try {
    res = await chrome.runtime.sendMessage({
      type: "GET_STATUS",
      tabId: tab?.id,
    });
  } catch (e) {
    $("status").textContent = "无法连接后台：" + e.message;
    return;
  }

  if (!res || res.error) {
    $("status").textContent = "无法连接后台：" + (res?.error || "未知错误");
    return;
  }

  const status = [];
  status.push(res.enabled ? "自动答题已启用" : "自动答题已停用");
  status.push(res.hasKey ? `Key 已配置（${res.model}）` : "未配置 API Key");
  if (res.dryRun) status.push("演练模式");
  $("status").textContent = status.join(" · ");
  renderEnabled(res.enabled);

  const lines = [];
  lines.push(
    `页面：${res.isTarget ? "目标页面 ✓" : "不在目标页面（不会触发）"}` +
      (res.isTarget && !res.hostGranted ? " · 未授权" : "")
  );
  lines.push(`自动下一集：${res.autoNext ? "开" : "关"}`);
  if (res.dialog?.found) {
    lines.push(
      `弹窗：<b>${TYPE_NAME[res.dialog.type] || esc(res.dialog.type)}</b>` +
        (res.dialog.answered ? "（已判题）" : "") +
        `<br/>${esc(res.dialog.question || "")}`
    );
  } else {
    lines.push("弹窗：当前无");
  }
  if (res.busy) lines.push("状态：<b>作答中…</b>");
  if (res.exam?.active) {
    lines.push(
      `作业/考试：已记录 <b>${res.exam.total}</b> 个入口，已处理 <b>${res.exam.done}</b> 个`
    );
  }
  if (res.paused) lines.push(`状态：<b>已暂停</b> ${esc(res.pauseReason || "")}`);
  $("meta").innerHTML = lines.join("<br/>");

  $("pause").textContent = res.paused ? "恢复本页" : "暂停本页";
  $("pause").className = res.paused ? "" : "danger";

  const pattern = patternFromUrl(tab?.url);
  const needAllow = !!pattern && (!res.isTarget || !res.hostGranted);
  const allow = $("allow");
  allow.hidden = !needAllow;
  allow.dataset.pattern = needAllow ? pattern : "";
  if (needAllow) allow.textContent = `＋ 将本页设为目标（${pattern}）`;

  const isExamPage = /onlineexamh5/i.test(tab?.url || "");
  $("examStart").hidden = !(isExamPage && res.isTarget && res.hostGranted);

  try {
    const lr = await chrome.runtime.sendMessage({ type: "GET_LOGS" });
    const logs = (lr?.logs || []).slice(0, 3);
    $("logs").textContent =
      logs
        .map((e) => {
          const t = new Date(e.at).toLocaleTimeString();
          return `${t} ${e.level || "info"} ${e.type || ""} ${
            e.order ? "order=" + e.order : ""
          } ${e.note || ""}`.trim();
        })
        .join("\n") || "（暂无）";
  } catch {
    // ignore
  }

  await refreshCatalog();
}

async function refreshCatalog() {
  const box = $("catalogList");
  const summary = $("catalogSummary");
  if (!tab?.id) {
    summary.textContent = "";
    box.textContent = "没有可读取的页面";
    return;
  }

  box.textContent = "读取中…";
  let res;
  try {
    res = await chrome.runtime.sendMessage({
      type: "GET_CATALOG",
      tabId: tab.id,
    });
  } catch (e) {
    summary.textContent = "";
    box.textContent = "读取目录失败：" + e.message;
    return;
  }

  if (!res || res.error) {
    summary.textContent = "";
    box.textContent = res?.error || "读取目录失败";
    return;
  }

  const cat = res.catalog;
  if (!cat || !Array.isArray(cat.rows) || !cat.rows.length) {
    summary.textContent = "";
    box.textContent = "当前页未识别到目录";
    return;
  }

  summary.textContent =
    `${cat.done}/${cat.total} 完成` +
    (cat.current ? ` · 当前 ${cat.current.code || ""}` : "");
  box.textContent = "";

  let lastChapter = "";
  const rows = cat.rows.slice(0, 80);
  for (const row of rows) {
    if (row.chapter && row.chapter !== lastChapter) {
      const h = document.createElement("div");
      h.className = "catChapter";
      h.textContent = row.chapter;
      box.appendChild(h);
      lastChapter = row.chapter;
    }

    const line = document.createElement("div");
    line.className = "catRow";

    const code = document.createElement("span");
    code.className = "catCode";
    code.textContent = row.code || "·";

    const title = document.createElement("span");
    title.className = "catTitle";
    title.textContent = row.title || "(无标题)";
    title.title = row.title || "";

    const status = document.createElement("span");
    status.className = "catStatus";
    if (row.current) {
      status.classList.add("current");
      status.textContent = "▶ 当前";
    } else if (row.done) {
      status.classList.add("done");
      status.textContent = "✓";
    } else if (Number(row.progress) > 0) {
      status.classList.add("progress");
      status.textContent = `${row.progress}%`;
    } else {
      status.textContent = "○";
    }

    line.append(code, title, status);
    box.appendChild(line);
  }

  if (cat.total > rows.length) {
    const more = document.createElement("div");
    more.className = "catEmpty";
    more.textContent = `还有 ${cat.total - rows.length} 条…`;
    box.appendChild(more);
  }
}

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  $("enabled").addEventListener("change", async () => {
    const input = $("enabled");
    const enabled = input.checked;
    input.disabled = true;
    setMsg(enabled ? "已开启自动答题" : "已关闭自动答题");
    try {
      const r = await chrome.runtime.sendMessage({
        type: "SET_ENABLED",
        enabled,
      });
      if (r?.error) throw new Error(r.error);
    } catch (e) {
      setMsg("切换失败：" + e.message, true);
    } finally {
      input.disabled = false;
      await refresh();
    }
  });

  $("scan").addEventListener("click", async () => {
    setMsg("扫描中…");
    try {
      const r = await chrome.runtime.sendMessage({
        type: "SCAN_NOW",
        tabId: tab?.id,
      });
      if (r?.error) setMsg(r.error, true);
      else if (!r?.found) setMsg("当前没有弹窗");
      else setMsg("已发现弹窗，开始处理");
    } catch (e) {
      setMsg(e.message, true);
    }
    await refresh();
  });

  $("pause").addEventListener("click", async () => {
    try {
      await chrome.runtime.sendMessage({
        type: "TOGGLE_PAUSE",
        tabId: tab?.id,
      });
    } catch (e) {
      setMsg(e.message, true);
    }
    await refresh();
  });

  $("allow").addEventListener("click", async () => {
    const pattern = $("allow").dataset.pattern;
    if (!pattern) return;

    setMsg("请求权限…");
    let granted = false;
    try {
      // 必须在用户手势里直接调用
      granted = await chrome.permissions.request({ origins: [pattern] });
    } catch (e) {
      setMsg("请求权限失败：" + e.message, true);
      return;
    }
    if (!granted) {
      setMsg("未授权，内容脚本不会注入", true);
      return;
    }

    try {
      const res = await chrome.runtime.sendMessage({
        type: "ADD_TARGET",
        pattern,
        tabId: tab?.id,
      });
      if (res?.error) throw new Error(res.error);
      setMsg("已加入目标页面，正在注入…");
    } catch (e) {
      setMsg("加入失败：" + e.message, true);
    }
    await refresh();
  });

  $("examStart").addEventListener("click", async () => {
    setMsg("正在读取作业/考试入口…");
    try {
      const r = await chrome.runtime.sendMessage({
        type: "EXAM_START",
        tabId: tab?.id,
      });
      if (!r?.ok) setMsg(r?.error || "启动失败", true);
      else if (r.paper) setMsg("已从当前答题页开始批量答题，提交后回到目录");
      else setMsg(`已开始批量答题，记录到 ${r.entries} 个入口`);
    } catch (e) {
      setMsg("启动失败：" + e.message, true);
    }
    await refresh();
  });

  $("options").addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
  });

  $("debug").addEventListener("click", () => {
    chrome.tabs.create({
      url: chrome.runtime.getURL("src/options/options.html#debug"),
    });
  });

  await refresh();
}

init();
