import { originPattern, normalizeLetters, sleep } from "../shared/util.js";
import { getSettings } from "./settings.js";

const VISION_TEST_IMAGE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABACAYAAADlNHIOAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAANCSURBVHhe7ZaxcSMxDABdiZpSPSpGraiOjxQ5cuJI0f3oZEomsQCBO/vxATCziUUSJBbk+e3P4bAUebyNfyj+LSUgmRKQTAlIpgQkUwKSKQHJlIBkSkAyJSCZEpBMCUimBCRTApIpAcmUgGRKQDIlIJkSkEwJSKYEJFMCkjEEHJeP6zLEdfk4juM0rPnw2+UEawycLsOkPj5PMGe2J0/eL67ncfL3iNTmsLx/HcUQwAlv56MYhxzPy22cfD0v1/X3WCFoH1boe4zlbbRieUPPL9c0BdhFtKGivTrUXwhaxxNcBH/eB6flcxjujkmdfAJow66rRvMuy7v1OxVi8uTYQft05l3ZUfwWhgSnAO5A7q5v0M3pDuorBF59GIfr4VgYJ8Yo41pgUQ1ZuH5AAC6Om3hB0voPJBxQbFTmtcXDmmKfMEbk1W4e3ajt8wICqBN50QdwyO75UcaIQkQFePDkhTGigXSo+WSOoAAyqxZj+vzcgUN6xpjiPcCaY17av7hJFrJxZANGBdCiyqZkB1DRHIXAm/cKb0eG80aaTUHuW9YgKMC3KB4QRcG4sRB3qBspaC4yzysbKC7bs0ZYgKszoGBizMq8EFZeKzifP6+v0SbAnsd9xQU4niFpXtv8vBAdIHYWY8d58/7HAmabg8Ph86OMtQQ0giLGQ3vy2md08lsCzIWhONyFd+aFmAJ7kTEWb55X3mLrHIxnjW0CjGdIJpX/er2YFyIEyG/Rd54jL4gdu3eG5xZtFKAt7jhYR3S8F2iQbl1HXpKpPqUE7AGacbMA2uDtchF/G69cz6wQs991RIOE14UxgVsgXwLKsUeAssE+pPHpGj/yFkP3hQXwM3SPWX7a8z1o3g4BeqJn0KE6HIWAm7bGOK7hKpojrzauBT5HIL4Frr9TgFqcNeQHRwIHhI2K5yQaoli+vA+MorpDfwn2CaCDtBCHJmA+FgLGuYMaAdbDvI0dEiZ12ClAf4Z8H6tYIeI3Qeu8WN6t+T012C2AnyHqOmJbITTpz5iusS3vE+U78wjv2R/sF1D8CCUgmRKQTAlIpgQkUwKSKQHJlIBkSkAyJSCZEpBMCUimBCRTApIpAcmUgGRKQDIlIJm/qH5Sw+iXMCkAAAAASUVORK5CYII=";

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

/**
 * 检测当前配置的模型是否能看图。
 * 用一张很小的红色测试图，不涉及任何课程/验证码内容。
 */
export async function testVision(settings) {
  const llm = settings.llm;
  if (!llm.apiKey) return { ok: false, error: "未配置 API Key" };
  try {
    const endpoint = endpointOf(llm.baseUrl);
    await ensurePermitted(endpoint);
    const messages = [
      {
        role: "system",
        content: "你是图像识别测试助手，只回答用户要求的内容。",
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "这张测试图里的英文单词是什么？只回答这个单词。",
          },
          { type: "image_url", image_url: { url: VISION_TEST_IMAGE } },
        ],
      },
    ];
    const text = await callOnce(endpoint, llm, messages, false, 200);
    const ok = /VISION/i.test(text);
    return {
      ok,
      text,
      error: ok
        ? ""
        : `当前模型没有识别出测试图片里的单词（返回：${text.slice(0, 80)}），可能不支持图片输入`,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 缓存视觉能力，换模型/地址后自动失效 */
export async function ensureVisionCapability(settings) {
  const llm = settings.llm;
  const sig = `${llm.baseUrl}|${llm.model}`;
  try {
    const { visionCapability } = await chrome.storage.local.get("visionCapability");
    if (
      visionCapability &&
      visionCapability.sig === sig &&
      Date.now() - Number(visionCapability.at || 0) < 30 * 60 * 1000
    ) {
      return visionCapability;
    }
  } catch {
    // ignore
  }
  const result = await testVision(settings);
  const cap = {
    sig,
    ok: !!result.ok,
    text: String(result.text || "").slice(0, 80),
    error: String(result.error || "").slice(0, 200),
    at: Date.now(),
  };
  try {
    await chrome.storage.local.set({ visionCapability: cap });
  } catch {
    // ignore
  }
  return cap;
}

function parseVisionTargets(content, count) {
  let txt = String(content || "").trim();
  txt = txt.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let obj;
  try {
    obj = JSON.parse(txt);
  } catch {
    const m = txt.match(/\{[\s\S]*\}/);
    if (!m) throw new Error("视觉模型输出无法解析：" + txt.slice(0, 120));
    obj = JSON.parse(m[0]);
  }

  const raw = Array.isArray(obj.targets)
    ? obj.targets
    : Array.isArray(obj.order)
      ? obj.order
      : obj.target != null
        ? [obj.target]
        : obj.answer != null
          ? [obj.answer]
          : obj.index != null
            ? [obj.index]
            : [];
  const targets = [];
  for (const value of raw) {
    const n = Math.round(Number(value));
    if (Number.isInteger(n) && n >= 1 && n <= count && !targets.includes(n)) {
      targets.push(n);
    }
  }
  if (!targets.length) throw new Error("视觉模型没有返回有效的图块编号");
  return {
    targets,
    confidence: Math.max(0, Math.min(1, Number(obj.confidence) || 0)),
    reason: String(obj.reason || "").slice(0, 120),
  };
}

/**
 * 用当前设置里的模型识别点选验证码。
 * image 是带编号的 data URL；返回 1-based targets。
 */
export async function solveCaptcha(prompt, image, count, settings) {
  const llm = settings.llm;
  if (!llm.apiKey) throw new Error("未配置 API Key");
  const endpoint = endpointOf(llm.baseUrl);
  await ensurePermitted(endpoint);
  const messages = [
    {
      role: "system",
      content:
        "你是图形点选验证码识别器。只能依据图片和题目作答，只输出 JSON，不要 Markdown。",
    },
    {
      role: "user",
      content: [
        {
          type: "text",
          text:
            `题目：${prompt}\n` +
            `图中有 ${count} 个候选图块，每个图块左上角有红色编号 1~${count}。\n` +
            "请找出符合题目要求的图块编号，可能不止一个；按点击顺序返回。\n" +
            '只输出 JSON：{"targets":[1],"confidence":0.8,"reason":"..."}',
        },
        { type: "image_url", image_url: { url: image } },
      ],
    },
  ];

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const text = await callOnce(endpoint, llm, messages, false, 400);
      return parseVisionTargets(text, count);
    } catch (e) {
      lastErr = e;
      if (attempt < 1) await sleep(500);
    }
  }
  throw lastErr || new Error("视觉模型调用失败");
}

function parseExamAnswers(content, state) {
  let txt = String(content || "").trim();
  txt = txt.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let obj;
  try {
    obj = JSON.parse(txt);
  } catch {
    const m = txt.match(/\{[\s\S]*\}/);
    if (!m) {
      // 有些模型会先输出“答案：A、C”再解释，解析这一段兜底
      const ans = txt.match(
        /(?:正确)?答案\s*(?:是|为|[:：])?\s*([A-F][A-F、,，\s]*)/i
      );
      if (ans) {
        const letters = normalizeLetters(ans[1]).filter((l) =>
          state.options.some((o) => o.letter === l)
        );
        if (letters.length) {
          return {
            answers: state.type === "multi" ? letters : [letters[0]],
            confidence: 0.5,
            reason: "from prose",
          };
        }
      }
      throw new Error("考试答题输出无法解析：" + txt.slice(0, 120));
    }
    obj = JSON.parse(m[0]);
  }
  const valid = state.options.map((o) => o.letter);
  const raw = Array.isArray(obj.answers)
    ? obj.answers
    : Array.isArray(obj.order)
      ? obj.order
      : obj.answer != null
        ? [obj.answer]
        : [];
  const flat = [];
  for (const item of raw) {
    for (const letter of normalizeLetters(String(item))) {
      if (valid.includes(letter) && !flat.includes(letter)) flat.push(letter);
    }
  }
  if (!flat.length) throw new Error("模型没有返回有效答案");
  const answers =
    state.type === "multi" ? flat : [flat[0]];
  return {
    answers,
    confidence: Math.max(0, Math.min(1, Number(obj.confidence) || 0)),
    reason: String(obj.reason || "").slice(0, 120),
  };
}

/** 作业/考试题：一次返回完整答案集合；多选返回多个字母 */
export async function solveExam(state, settings) {
  const llm = settings.llm;
  if (!llm.apiKey) throw new Error("未配置 API Key");
  const endpoint = endpointOf(llm.baseUrl);
  await ensurePermitted(endpoint);
  const typeName =
    state.type === "multi"
      ? "多选题（正确项可能不止一个）"
      : state.type === "judge"
        ? "判断题"
        : "单选题";
  const options = state.options
    .map((o) => `${o.letter}. ${o.text}`)
    .join("\n");
  const messages = [
    {
      role: "system",
      content:
        "你是严谨的课程作业/考试答题助手。只依据题干和选项作答，不编造。不要输出思考过程、解释或选项复述，只输出一个 JSON 对象，不要 Markdown。",
    },
    {
      role: "user",
      content:
        `课程/试卷：${state.title || "未知"}\n` +
        `题型：${typeName}\n` +
        `题干：${state.stem || "（题干未成功抽取，请仅根据选项和课程背景判断）"}\n` +
        `选项：\n${options}\n` +
        `返回格式：{"answers":["A"],"confidence":0.8,"reason":"..."}\n` +
        `只输出这个 JSON；不要写分析过程，不要复述选项。\n` +
        `单选题/判断题 answers 恰好一个字母；多选题 answers 给出全部正确项。字母只能来自 ${state.options
          .map((o) => o.letter)
          .join("/")}。`,
    },
  ];

  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const content = await callOnce(
        endpoint,
        llm,
        messages,
        attempt === 0,
        1800
      );
      return parseExamAnswers(content, state);
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await sleep(500);
    }
  }
  throw lastErr || new Error("考试答题模型调用失败");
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

  const [textResult, vision] = await Promise.allSettled([
    solve(demo, settings),
    testVision(settings),
  ]);

  const visionResult =
    vision.status === "fulfilled"
      ? vision.value
      : { ok: false, error: vision.reason?.message || String(vision.reason) };

  try {
    await chrome.storage.local.set({
      visionCapability: {
        sig: `${settings.llm.baseUrl}|${settings.llm.model}`,
        ok: !!visionResult.ok,
        text: String(visionResult.text || "").slice(0, 80),
        error: String(visionResult.error || "").slice(0, 200),
        at: Date.now(),
      },
    });
  } catch {
    // ignore
  }

  if (textResult.status !== "fulfilled") {
    return {
      ok: false,
      error: textResult.reason?.message || String(textResult.reason),
      vision: visionResult,
    };
  }
  return { ok: true, plan: textResult.value, vision: visionResult };
}
