import { originPattern, normalizeLetters, sleep } from "../shared/util.js";
import { getSettings } from "./settings.js";

const SYSTEM_PROMPT = `你是一个严谨的答题助手，帮助完成课程弹题。只依据题目和给出的选项作答，不要引入题目以外的信息。
输出必须是一个 JSON 对象，不要 Markdown 代码块，不要任何多余文字；键固定为 order、confidence、reason。
order 是一个数组，必须包含且只包含题目实际给出的全部选项字母；选项数量不固定，不要套用固定数量，也不要补题目没有的字母。
规则：
1. order 按"最可能是正确答案"从高到低排序，不重复、不遗漏。
2. 单选题/判断题：order[0] 就是答案。
3. 多选题：正确项可能不止一个；order 的前若干位就是认为的正确项集合，按确定性排序。
4. confidence 取值 0 到 1。`;

function endpointOf(baseUrl) {
  const u = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!u) throw new Error("未配置 LLM API 地址");
  if (/\/chat\/completions$/.test(u)) return u;
  return u + "/chat/completions";
}

async function ensurePermitted(url) {
  const pattern = originPattern(url);
  if (!pattern) throw new Error("LLM API 地址无效");
  const ok = await chrome.permissions.contains({ origins: [pattern] });
  if (!ok) {
    throw new Error("缺少访问 LLM 域名的权限：请到扩展设置页点一次“保存”并允许授权");
  }
}

function buildMessages(state) {
  const typeName =
    state.type === "multi"
      ? "多选题（正确项可能不止一个）"
      : state.type === "judge"
        ? "判断题"
        : "单选题";
  const letters = state.options.map((o) => o.letter).join("/");
  const options = state.options.map((o) => `${o.letter}. ${o.text}`).join("\n");
  return [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content:
        `题型：${typeName}\n` +
        `选项字母只能是 ${letters}。order 必须包含且只包含这些字母，不要输出题目没有给出的字母。\n` +
        `输出格式示例（字母数量仅演示格式，必须替换为题目实际选项）：` +
        `{"order":["A","B"],"confidence":0.5,"reason":"..."}\n` +
        `题目：${state.question}\n选项：\n${options}`,
    },
  ];
}

function contentText(value) {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && typeof value.text === "string") {
    return value.text.trim();
  }
  if (Array.isArray(value)) {
    return value
      .map((part) =>
        typeof part === "string" ? part : part?.text || ""
      )
      .join("")
      .trim();
  }
  return "";
}

function extractAssistantText(data) {
  const choice = data?.choices?.[0];
  const message = choice?.message;
  let content = contentText(message?.content);
  if (!content) content = contentText(choice?.text);
  if (!content) {
    // 部分推理模型会只给 reasoning_content；先拿来解析，避免直接空响应
    content = contentText(
      message?.reasoning_content ?? message?.reasoning
    );
  }
  if (content) return content;

  if (data?.error?.message) {
    throw new Error("LLM 接口错误：" + data.error.message);
  }
  if (choice?.finish_reason === "length") {
    throw new Error(
      "LLM 输出被截断（finish_reason=length），请换模型或增大 max_tokens"
    );
  }
  throw new Error(
    `LLM 返回内容为空（finish_reason=${
      choice?.finish_reason || "未知"
    }，model=${data?.model || "未知"}）`
  );
}

async function callOnce(endpoint, llm, messages, allowJsonMode, maxTokens = 1200) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), llm.timeoutMs || 30000);
  try {
    const body = {
      model: llm.model || "deepseek-chat",
      messages,
      temperature: typeof llm.temperature === "number" ? llm.temperature : 0,
      max_tokens: maxTokens,
      stream: false,
    };
    if (allowJsonMode) body.response_format = { type: "json_object" };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${llm.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });

    const text = await res.text();
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${text.slice(0, 200)}`);

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("LLM 返回不是 JSON：" + text.slice(0, 120));
    }
    return extractAssistantText(data);
  } finally {
    clearTimeout(timer);
  }
}

function parsePlan(content, options) {
  let txt = String(content || "").trim();
  txt = txt.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");

  let obj;
  try {
    obj = JSON.parse(txt);
  } catch {
    const m = txt.match(/\{[\s\S]*\}/);
    if (!m) throw new Error("LLM 输出无法解析：" + txt.slice(0, 120));
    obj = JSON.parse(m[0]);
  }

  const valid = options.map((o) => o.letter);
  const raw = Array.isArray(obj.order)
    ? obj.order
    : typeof obj.order === "string"
      ? normalizeLetters(obj.order)
      : Array.isArray(obj.choices)
        ? obj.choices
        : obj.answer != null
          ? [obj.answer]
          : [];

  const flat = [];
  for (const item of raw) {
    for (const letter of normalizeLetters(String(item))) {
      if (valid.includes(letter)) flat.push(letter);
    }
  }
  if (!flat.length) throw new Error("LLM 没有返回任何有效选项");

  const order = [...new Set(flat)];
  for (const letter of valid) {
    if (!order.includes(letter)) order.push(letter);
  }

  return {
    order,
    confidence: Number(obj.confidence) || 0,
    reason: String(obj.reason || "").slice(0, 60),
  };
}

/**
 * state: { type, question, options:[{letter,text}] }
 * 返回 { order:[...全部选项按可能性降序], confidence, reason }
 */
export async function solve(state, settings) {
  const llm = settings.llm;
  if (!llm.apiKey) throw new Error("未配置 API Key");
  const endpoint = endpointOf(llm.baseUrl);
  await ensurePermitted(endpoint);

  const messages = buildMessages(state);
  let lastErr = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const content = await callOnce(
        endpoint,
        llm,
        messages,
        attempt === 0,
        attempt === 2 ? 1800 : 1200
      );
      return parsePlan(content, state.options);
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await sleep(600);
    }
  }
  throw lastErr || new Error("LLM 调用失败");
}

export async function testConnection() {
  const settings = await getSettings();
  const demo = {
    type: "single",
    question: "2 + 2 等于多少？",
    options: [
      { letter: "A", text: "3" },
      { letter: "B", text: "4" },
      { letter: "C", text: "5" },
      { letter: "D", text: "6" },
    ],
  };
  try {
    const plan = await solve(demo, settings);
    return { ok: true, plan };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
