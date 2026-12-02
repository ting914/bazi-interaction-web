// 命盤解讀站 Cloudflare Worker
// 功能：接收前端上傳的三張命盤截圖，帶上擷取 prompt 呼叫 Gemini，回傳結構化的命盤 JSON。
// API key 只存在 Cloudflare 的環境變數 GEMINI_API_KEY，不會出現在前端或 GitHub。
//
// 需要的環境變數（Cloudflare 後台 Settings → Variables and Secrets）：
//   GEMINI_API_KEY   必填，類型選 Secret
//   GEMINI_MODEL     選填，預設 gemini-3.8-flash
//   ALLOWED_ORIGINS  選填，允許呼叫的網址，多個用逗號分隔，預設 https://ting914.github.io

const REPO_RAW = "https://raw.githubusercontent.com/ting914/bazi-interaction-web/main";
const DEFAULT_MODEL = "gemini-3.8-flash";
const DEFAULT_ORIGINS = "https://ting914.github.io";
const ALLOWED_MIME = ["image/png", "image/jpeg", "image/webp"];
const MAX_TOTAL_BASE64 = 15 * 1024 * 1024; // 約 11MB 的圖片

// prompt 與 schema 直接讀 repo 裡的檔案，只維護一份，改 repo 就會生效
let cached = null;
let cachedAt = 0;

async function loadPromptAndSchema() {
  if (cached && Date.now() - cachedAt < 5 * 60 * 1000) return cached;
  const [mdRes, schemaRes] = await Promise.all([
    fetch(`${REPO_RAW}/prompts/extract_prompt.md`),
    fetch(`${REPO_RAW}/prompts/chart_schema.json`),
  ]);
  if (!mdRes.ok || !schemaRes.ok) throw new Error("無法讀取 GitHub 上的 prompt 或 schema");
  const md = await mdRes.text();
  // extract_prompt.md 第一個 --- 之前是給人看的說明，之後才是真正的 prompt
  const parts = md.split(/\n---\n/);
  const prompt = (parts.length > 1 ? parts.slice(1).join("\n---\n") : md).trim();
  const schema = await schemaRes.json();
  cached = { prompt, schema };
  cachedAt = Date.now();
  return cached;
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(",").map((s) => s.trim());
  const headers = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
  if (allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors },
  });
}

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

  const { prompt, schema } = await loadPromptAndSchema();
  const model = env.GEMINI_MODEL || DEFAULT_MODEL;

  const callGemini = () => fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              { text: prompt },
              ...images.map((img) => ({ inline_data: { mime_type: img.mimeType, data: img.data } })),
            ],
          },
        ],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: schema,
          temperature: 0,
          // 擷取不需要深度推理，調低思考程度可以加快回應
          thinkingConfig: { thinkingLevel: "low" },
        },
      }),
    }
  );

  let geminiRes = await callGemini();
  // Google 伺服器暫時錯誤或忙碌（500、503）時，等 2 秒自動重試一次
  if (geminiRes.status === 500 || geminiRes.status === 503) {
    await new Promise((r) => setTimeout(r, 2000));
    geminiRes = await callGemini();
  }

  if (!geminiRes.ok) {
    const raw = await geminiRes.text();
    console.error("Gemini error", geminiRes.status, raw);
    // 把 Gemini 的錯誤原因一起回傳，方便除錯；內容不含 API key
    let reason = raw.slice(0, 500);
    try {
      reason = JSON.parse(raw)?.error?.message || reason;
    } catch {}
    const msg = geminiRes.status === 429 ? "目前使用人數較多，請稍後再試" : "AI 讀取失敗，請稍後再試";
    return json({ error: msg, detail: { gemini_status: geminiRes.status, model, reason } }, 502, cors);
  }

  const result = await geminiRes.json();
  const text = result?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
  try {
    return json(JSON.parse(text), 200, cors);
  } catch {
    console.error("Gemini 回傳的不是 JSON", text);
    return json({ error: "AI 回傳格式錯誤，請重新上傳" }, 502, cors);
  }
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/extract") {
      if (!env.GEMINI_API_KEY) return json({ error: "伺服器尚未設定 GEMINI_API_KEY" }, 500, cors);
      try {
        return await handleExtract(request, env, cors);
      } catch (err) {
        console.error(err);
        return json({ error: "伺服器發生錯誤，請稍後再試" }, 500, cors);
      }
    }
    return json({ error: "找不到這個路徑" }, 404, cors);
  },
};
