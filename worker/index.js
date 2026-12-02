// 命盤解讀站 Cloudflare Worker
//
// POST /extract    接收三張命盤截圖，呼叫 Gemini 擷取成結構化的命盤 JSON
// POST /interpret  接收命盤與程式計算結果，從知識庫檢索相關段落（RAG），呼叫 Gemini 產生解讀卡片
// POST /dayun      為目前以外的每一步大運產生解讀（與 /interpret 同時在背景執行）
//
// API key 只存在 Cloudflare 的環境變數 GEMINI_API_KEY，不會出現在前端或 GitHub。
// prompt、schema、知識庫都直接讀 GitHub repo 的檔案，改 repo 就會生效，不用重新部署。
//
// 需要的環境變數（Cloudflare 後台 Settings → Variables and Secrets）：
//   GEMINI_API_KEY   必填，類型選 Secret
//   GEMINI_MODEL     選填，可填多個模型用逗號分隔，依序備援；預設 gemini-3.5-flash-lite,gemini-3.8-flash
//   ALLOWED_ORIGINS  選填，允許呼叫的網址，多個用逗號分隔，預設 https://ting914.github.io

const REPO_RAW = "https://raw.githubusercontent.com/ting914/bazi-interaction-web/main";
const DEFAULT_MODEL = "gemini-3.5-flash-lite,gemini-3.8-flash";
const DEFAULT_ORIGINS = "https://ting914.github.io";
const ALLOWED_MIME = ["image/png", "image/jpeg", "image/webp"];
const MAX_TOTAL_BASE64 = 15 * 1024 * 1024; // 約 11MB 的圖片
const MAX_INTERPRET_BODY = 64 * 1024;
const CACHE_MS = 5 * 60 * 1000;
// 這些狀態代表模型忙碌、暫時錯誤或逾時，換下一個模型可能就會成功
const RETRYABLE = [429, 500, 502, 503, 504, 524, "timeout"];
// 每個模型最多等這麼久，超過就換下一個，避免卡在忙碌的模型上
const MODEL_TIMEOUT_MS = 25 * 1000;

// ---------- 讀取 repo 檔案（快取 5 分鐘） ----------

const fileCache = new Map();

async function loadRepoFile(path, asJson) {
  const hit = fileCache.get(path);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const res = await fetch(`${REPO_RAW}/${path}`);
  if (!res.ok) throw new Error(`無法讀取 GitHub 上的 ${path}`);
  const value = asJson ? await res.json() : await res.text();
  fileCache.set(path, { value, at: Date.now() });
  return value;
}

// prompt 檔第一個 --- 之前是給人看的說明，之後才是真正的 prompt
async function loadPrompt(path) {
  const md = await loadRepoFile(path, false);
  const parts = md.split(/\n---\n/);
  return (parts.length > 1 ? parts.slice(1).join("\n---\n") : md).trim();
}

// ---------- 共用工具 ----------

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(",").map((s) => s.trim());
  const headers = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Expose-Headers": "X-Gemini-Model",
    "Vary": "Origin",
  };
  if (allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

// 依序嘗試每個模型；遇到忙碌（429）或暫時錯誤（500、503）就換下一個
async function generateJson(env, parts, schema, { temperature, thinkingLevel }) {
  const models = (env.GEMINI_MODEL || DEFAULT_MODEL).split(",").map((s) => s.trim()).filter(Boolean);
  const attempts = [];

  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);
    let res;
    let result;
    try {
      res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: {
              responseMimeType: "application/json",
              responseSchema: schema,
              temperature,
              thinkingConfig: { thinkingLevel },
            },
          }),
          signal: controller.signal,
        }
      );
      // 回應內容也要在時限內讀完
      if (res.ok) result = await res.json();
    } catch (err) {
      clearTimeout(timer);
      const timedOut = err?.name === "AbortError";
      console.error("Gemini fetch failed", model, err);
      attempts.push({
        model,
        gemini_status: timedOut ? "timeout" : "network",
        reason: timedOut ? `超過 ${MODEL_TIMEOUT_MS / 1000} 秒沒有回應` : String(err?.message || err),
      });
      if (timedOut) continue;
      break;
    }
    clearTimeout(timer);

    if (res.ok) {
      const text = result?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
      try {
        return { ok: true, model, data: JSON.parse(text) };
      } catch {
        console.error("Gemini 回傳的不是 JSON", model, text);
        attempts.push({ model, gemini_status: 200, reason: "回傳內容不是 JSON" });
        continue;
      }
    }

    const raw = await res.text();
    console.error("Gemini error", model, res.status, raw);
    // 記下 Gemini 的錯誤原因，方便除錯；內容不含 API key
    let reason = raw.slice(0, 500);
    try {
      reason = JSON.parse(raw)?.error?.message || reason;
    } catch {}
    attempts.push({ model, gemini_status: res.status, reason });

    // 400、403、404 這類錯誤換模型也不會好，直接停止
    if (!RETRYABLE.includes(res.status)) break;
  }

  return { ok: false, attempts };
}

function geminiFailure(attempts, cors) {
  const busy = attempts.every((a) => RETRYABLE.includes(a.gemini_status));
  const msg = busy ? "AI 目前使用人數較多，請稍後再試" : "AI 處理失敗，請稍後再試";
  return json({ error: msg, detail: attempts }, 502, cors);
}

// ---------- /extract：截圖擷取 ----------

async function handleExtract(request, env, cors) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "請求格式錯誤，需為 JSON" }, 400, cors);
  }

  const images = body.images;
  if (!Array.isArray(images) || images.length !== 3) {
    return json({ error: "請上傳三張截圖：基本信息、八字四柱、大運流年" }, 400, cors);
  }
  let total = 0;
  for (const img of images) {
    if (!img || !ALLOWED_MIME.includes(img.mimeType) || typeof img.data !== "string") {
      return json({ error: "截圖只接受 PNG、JPG 或 WebP" }, 400, cors);
    }
    total += img.data.length;
  }
  if (total > MAX_TOTAL_BASE64) {
    return json({ error: "截圖檔案太大，請縮小後再上傳" }, 413, cors);
  }

  const [prompt, schema] = await Promise.all([
    loadPrompt("prompts/extract_prompt.md"),
    loadRepoFile("prompts/chart_schema.json", true),
  ]);
  const parts = [
    { text: prompt },
    ...images.map((img) => ({ inline_data: { mime_type: img.mimeType, data: img.data } })),
  ];

  // 擷取只需照抄，不需深度推理：溫度 0、低思考程度
  const out = await generateJson(env, parts, schema, { temperature: 0, thinkingLevel: "low" });
  if (!out.ok) return geminiFailure(out.attempts, cors);
  return json(out.data, 200, { ...cors, "X-Gemini-Model": out.model });
}

// ---------- /interpret：RAG 檢索與解讀 ----------

// 依命盤與計算結果，從知識庫挑出這次解讀需要的段落
function retrieve(kb, chart, analysis) {
  const dm = analysis.day_master?.stem;
  const shishenNeeded = new Set(Object.keys(analysis.shishen_count || {}));
  [analysis.current_dayun?.shishen, analysis.current_dayun?.branch_shishen,
   analysis.liunian?.shishen, analysis.liunian?.branch_shishen]
    .filter(Boolean)
    .forEach((s) => shishenNeeded.add(s));

  const mingGe = String(analysis.ming_ge || "");
  const mingGeKey = Object.keys(kb.mingge.map).find((k) => k === mingGe || k.split("／")[0] === mingGe)
    || Object.keys(kb.mingge.map).find((k) => (kb.mingge.map[k].alias || []).includes(mingGe));

  const wxNeeded = [...(analysis.wuxing_excess || []), ...(analysis.wuxing_lack || [])];
  const allRelations = [
    ...(analysis.relations?.natal || []),
    ...(analysis.relations?.dayun || []),
    ...(analysis.relations?.liunian || []),
  ];
  const relationTypes = [...new Set(allRelations.map((r) => r.type))];

  const glossaryTerms = ["日主", "藏干", "十神", "身強／身弱", "命格", "大運", "流年"];
  if (analysis.suiyun_binglin) glossaryTerms.push("歲運並臨");

  return {
    日主: dm && kb.tiangan[dm] ? { [dm]: kb.tiangan[dm], 說明: kb.tiangan_note } : null,
    十神: Object.fromEntries([...shishenNeeded].filter((s) => kb.shishen.meanings[s]).map((s) => [s, kb.shishen.meanings[s]])),
    命格: mingGeKey ? { [mingGeKey]: kb.mingge.map[mingGeKey], 說明: kb.mingge.note } : { 說明: "命格名稱不在知識庫中，請以十神說明解讀" },
    五行: {
      生剋: kb.wuxing.relations,
      旺缺: Object.fromEntries(wxNeeded.map((wx) => [wx, kb.wuxing.traits[wx]])),
    },
    身強弱: kb.strength,
    地支關係: Object.fromEntries(relationTypes.map((t) => [t, kb.dizhi_relations.meaning[t]])),
    半合規則: relationTypes.includes("半合") ? kb.dizhi_relations.banhe.note : undefined,
    術語: Object.fromEntries(glossaryTerms.map((t) => [t, kb.glossary[t]])),
    cards: kb.cards,
    output_rules: kb.output_rules,
  };
}

async function handleInterpret(request, env, cors) {
  const text = await request.text();
  if (text.length > MAX_INTERPRET_BODY) return json({ error: "資料太大" }, 413, cors);

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "請求格式錯誤，需為 JSON" }, 400, cors);
  }
  const { chart, analysis } = body;
  if (!chart?.pillars || !chart?.basic || !analysis?.day_master) {
    return json({ error: "缺少命盤或計算結果" }, 400, cors);
  }

  const [prompt, schema, kb] = await Promise.all([
    loadPrompt("prompts/interpret_prompt.md"),
    loadRepoFile("prompts/interpret_schema.json", true),
    loadRepoFile("data/bazi_knowledge.json", true),
  ]);

  const context = retrieve(kb, chart, analysis);
  const parts = [
    { text: prompt },
    { text: `## 命盤\n${JSON.stringify({ basic: chart.basic, pillars: chart.pillars })}` },
    { text: `## 計算結果\n${JSON.stringify(analysis)}` },
    { text: `## 知識庫\n${JSON.stringify(context)}` },
  ];

  // 解讀需要一點變化與推理：溫度 0.7、低思考程度（兼顧速度）
  const out = await generateJson(env, parts, schema, { temperature: 0.7, thinkingLevel: "low" });
  if (!out.ok) return geminiFailure(out.attempts, cors);
  return json(out.data, 200, { ...cors, "X-Gemini-Model": out.model });
}

// ---------- /dayun：其他大運解讀 ----------

async function handleDayun(request, env, cors) {
  const text = await request.text();
  if (text.length > MAX_INTERPRET_BODY) return json({ error: "資料太大" }, 413, cors);

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "請求格式錯誤，需為 JSON" }, 400, cors);
  }
  const { chart, analysis } = body;
  const steps = (analysis?.dayun_steps || []).filter((d) => !d.is_current);
  if (!chart?.basic || !analysis?.day_master || !steps.length) {
    return json({ error: "缺少命盤或大運資料" }, 400, cors);
  }

  const [prompt, schema, kb] = await Promise.all([
    loadPrompt("prompts/dayun_prompt.md"),
    loadRepoFile("prompts/dayun_schema.json", true),
    loadRepoFile("data/bazi_knowledge.json", true),
  ]);

  // 檢索：這幾步大運會用到的十神、地支關係，以及人生階段的參考方向
  const shishenNeeded = new Set(steps.flatMap((d) => [d.shishen, d.branch_shishen]).filter(Boolean));
  const relationTypes = new Set(steps.flatMap((d) => (d.relations || []).map((r) => r.type)));
  const context = {
    十神: Object.fromEntries([...shishenNeeded].filter((s) => kb.shishen.meanings[s]).map((s) => [s, kb.shishen.meanings[s]])),
    地支關係: Object.fromEntries([...relationTypes].map((t) => [t, kb.dizhi_relations.meaning[t]])),
    半合規則: relationTypes.has("半合") ? kb.dizhi_relations.banhe.note : undefined,
    身強弱: kb.strength,
    大運: kb.glossary["大運"],
    dayun_guide: {
      note: kb.dayun_guide.note,
      stages: kb.dayun_guide.stages,
      shishen: Object.fromEntries([...shishenNeeded].filter((s) => kb.dayun_guide.shishen[s]).map((s) => [s, kb.dayun_guide.shishen[s]])),
    },
    output_rules: kb.output_rules,
  };

  const summary = {
    日主: analysis.day_master,
    命格: analysis.ming_ge,
    身強弱: analysis.strength,
    有利五行: analysis.favorable,
  };
  const stepData = steps.map((d) => ({
    start_year: d.start_year,
    period_text: d.period_text,
    life_stage: d.life_stage,
    干支: d.stem + d.branch,
    天干十神: d.shishen,
    地支十神: d.branch_shishen,
    五行對日主: d.wuxing,
    與命盤的地支關係: (d.relations || []).map((r) => r.name),
  }));

  const parts = [
    { text: prompt },
    { text: `## 命盤摘要\n${JSON.stringify(summary)}` },
    { text: `## 要解讀的大運\n${JSON.stringify(stepData)}` },
    { text: `## 知識庫\n${JSON.stringify(context)}` },
  ];

  const out = await generateJson(env, parts, schema, { temperature: 0.7, thinkingLevel: "low" });
  if (!out.ok) return geminiFailure(out.attempts, cors);
  return json(out.data, 200, { ...cors, "X-Gemini-Model": out.model });
}

// ---------- 路由 ----------

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const { pathname } = new URL(request.url);
    const routes = { "/extract": handleExtract, "/interpret": handleInterpret, "/dayun": handleDayun };
    const handler = request.method === "POST" ? routes[pathname] : null;
    if (!handler) return json({ error: "找不到這個路徑" }, 404, cors);
    if (!env.GEMINI_API_KEY) return json({ error: "伺服器尚未設定 GEMINI_API_KEY" }, 500, cors);

    try {
      return await handler(request, env, cors);
    } catch (err) {
      console.error(err);
      return json({ error: "伺服器發生錯誤，請稍後再試" }, 500, cors);
    }
  },
};
