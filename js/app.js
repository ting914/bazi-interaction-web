// 命盤解讀站：單頁式網站主程式
// 流程：1 排盤（到算命網）→ 2 截圖上傳（三張，大運流年可分段）→ /extract 擷取 → 知識庫檢查 → 程式計算
//       → 3 看結果（命盤、三大主題、大運流年），/interpret 與 /dayun 在背景同時產生解讀
// 每一頁最上方都有「現在請你」框：一句指示＋一個主要按鈕，內容隨狀態改變
import { WORKER_URL, KNOWLEDGE_URL } from "./config.js?v=20261221-2";
import { validateChart, analyzeChart, ganzhiOfYear, computeShishen, termInChart } from "./chart.js?v=20261221-2";
import { makeShareImage, saveShareImage } from "./share.js?v=20261221-2";
import { prepareImages, MAX_PIECES } from "./upload.js?v=20261221-2";

// ---------- 狀態 ----------

const STORE_KEY = "bazi-session-v1";
const SITE = "https://www.suanming.com.tw/";
const state = {
  kb: null,
  opened: false, // 第 1 步是否按過「打開算命網」
  device: detectDevice(),
  files: [[], [], []], // 每格是 [{ file, url }]；第一格（總覽卡＋基本資訊）、第二格（八字四柱）可有 2 張，第三格（大運流年）可有多張
  extracting: false,
  extractFailed: false, // 上次讀取失敗或檢查沒通過，「現在請你」改成請使用者換圖
  chart: null,
  analysis: null,
  reading: null,
  readingStatus: "idle", // idle | loading | done | error
  readingError: "",
  dayunTexts: null, // { [start_year]: { headline, detail, advice } }
  dayunStatus: "idle",
  term: "日主",
  dayunIndex: null,
  coachSeen: false, // 命盤頁「虛線的字都能點」提示
  seen: { reading: false, luck: false }, // 解讀完成後是否看過，用來標「還沒看」
  toasted: { reading: false, luck: false },
};

function save() {
  try {
    sessionStorage.setItem(STORE_KEY, JSON.stringify({ chart: state.chart, analysis: state.analysis, reading: state.reading, dayunTexts: state.dayunTexts }));
  } catch {}
}
function restore() {
  try {
    const s = JSON.parse(sessionStorage.getItem(STORE_KEY) || "null");
    if (s?.chart && s?.analysis) {
      state.chart = s.chart;
      state.analysis = s.analysis;
      state.reading = s.reading || null;
      state.readingStatus = s.reading ? "done" : "idle";
      state.dayunTexts = s.dayunTexts || null;
      state.dayunStatus = s.dayunTexts ? "done" : "idle";
      state.coachSeen = true;
      state.seen = { reading: true, luck: true };
      state.toasted = { reading: true, luck: true };
    }
  } catch {}
}

const kbReady = fetch(KNOWLEDGE_URL).then((r) => r.json()).then((kb) => (state.kb = kb));

// ---------- 小工具 ----------

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const currentView = () => (location.hash || "#cover").slice(1);

async function post(path, payload) {
  const res = await fetch(`${WORKER_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  let data = {};
  try { data = await res.json(); } catch {}
  return { ok: res.ok, status: res.status, data };
}

// Gemini 忙線（各模型都回 429／503 或逾時）時，等一下自動重試，不用使用者自己按
const RETRY_STATUS = [429, 500, 502, 503, 504, 524, "timeout", "network"];
const retryNote = { extract: "", interpret: "", dayun: "" }; // 顯示在進度上的重試訊息

function isBusy({ ok, status, data }) {
  if (ok) return false;
  if (status === 0) return true; // 連線失敗
  return Array.isArray(data?.detail) && data.detail.length > 0 && data.detail.every((d) => RETRY_STATUS.includes(d.gemini_status));
}

async function postWithRetry(path, payload, key, delays, onRetry) {
  for (let attempt = 0; ; attempt++) {
    let result;
    try {
      result = await post(path, payload);
    } catch (err) {
      result = { ok: false, status: 0, data: { error: `連線失敗：${err.message}` } };
    }
    if (!isBusy(result) || attempt >= delays.length) {
      retryNote[key] = "";
      onRetry?.();
      return result;
    }
    console.warn(`${path} 忙線，${delays[attempt] / 1000} 秒後重試`, result.data?.detail);
    retryNote[key] = `AI 目前人多，自動重試中（第 ${attempt + 1} 次，共 ${delays.length} 次）…`;
    onRetry?.();
    await sleep(delays[attempt]);
  }
}

function detectDevice() {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua)) return "iphone";
  if (/Android/.test(ua)) return "android";
  if (/Macintosh/.test(ua)) return navigator.maxTouchPoints > 1 ? "iphone" : "mac";
  return "windows";
}
const isPhone = () => state.device === "iphone" || state.device === "android";

// 「現在請你」框的內容
function todo({ now = "現在請你", what, sub = "", acts = "" }) {
  return `<div class="say"><span class="now">${now}</span><span class="what">${what}</span>${sub ? `<span class="sub">${sub}</span>` : ""}</div>${acts ? `<div class="acts">${acts}</div>` : ""}`;
}

// ---------- 路由 ----------

const RESULT_VIEWS = ["chart", "reading", "luck"];
const STEPS = [
  { name: "排盤", href: "#step1" },
  { name: "截圖上傳", href: "#step2" },
  { name: "看結果", href: "#chart" },
];

function route() {
  let view = currentView();
  if (view === "step3") {
    // 舊版的上傳頁網址
    view = "step2";
    history.replaceState(null, "", "#step2");
  }
  if (!$(`[data-view="${view}"]`)) view = "cover";
  if (RESULT_VIEWS.includes(view) && !state.chart) {
    view = state.files.some((f) => f.length) ? "step2" : "step1";
    history.replaceState(null, "", `#${view}`);
  }

  $$("[data-view]").forEach((s) => (s.hidden = s.dataset.view !== view));
  const section = $(`[data-view="${view}"]`);
  const step = Number(section.dataset.step || 0);

  $("#masthead").hidden = view === "cover";
  $("#steps").innerHTML = STEPS.map((s, i) => {
    const n = i + 1;
    const current = n === step ? ' aria-current="step"' : "";
    const reachable = n < 3 || state.chart;
    const inner = `<span class="num">STEP ${n}</span><span class="name">${s.name}</span>`;
    return `<li>${reachable ? `<a href="${s.href}"${current}>${inner}</a>` : `<span class="step"${current}>${inner}</span>`}</li>`;
  }).join("");

  $("#pageNo").textContent = `p. ${section.dataset.page}`;
  $("#footNote").textContent = view === "luck"
    ? "干支、十神與合沖關係由程式依規則計算；說明文字由 Gemini 生成，僅供娛樂參考"
    : view === "reading"
      ? "本解讀由 Gemini 依命盤與命理知識庫生成，僅供娛樂參考"
      : "解讀內容由 AI 生成，僅供娛樂參考";

  if (view === "step1") renderTodo1();
  if (view === "step2") renderStep2();
  if (view === "chart") renderChart();
  if (view === "reading") renderReading();
  if (view === "luck") {
    state.dayunIndex = null; // 每次進到這頁都先回到目前大運，避免停在之前點過的那一步
    renderLuck();
  }
  if (RESULT_VIEWS.includes(view)) renderTop(view);
  window.scrollTo(0, 0);
}

// ---------- 第 1 步：排盤 ----------

function renderTodo1() {
  $("#todo1").innerHTML = state.opened
    ? todo({
        now: "排好了嗎？",
        what: "看到結果頁後，回到這裡按下一步",
        sub: `${isPhone() ? "從瀏覽器的分頁切回這個頁面。" : ""}結果頁最上面是深色的總覽卡，往下有「基本資訊」「八字四柱」「大運流年」。`,
        acts: `<a class="btn-dark" href="#step2">我排好了，下一步 <span aria-hidden="true">→</span></a>
               <a class="link" href="${SITE}" target="_blank" rel="noopener">再開一次算命網</a>`,
      })
    : todo({
        what: "打開算命網，照下面的編號填好生日，按「開始排盤」",
        sub: "算命網會開在新分頁，這個分頁不要關。",
        acts: `<a class="btn-dark" href="${SITE}" target="_blank" rel="noopener" data-open>打開算命網 <span aria-hidden="true">↗</span></a>
               <a class="link" href="#step2">我已經排好了</a>`,
      });
}

document.addEventListener("click", (e) => {
  if (e.target.closest("[data-open]")) {
    state.opened = true;
    setTimeout(renderTodo1, 300);
  }
});

// ---------- 第 2 步：截圖並上傳 ----------

const HOW = {
  iphone: "同時按 <kbd>側邊按鈕</kbd>＋<kbd>音量上</kbd>，截圖會存在「照片」。截完從瀏覽器切回這個分頁，點發亮的格子選圖。",
  android: "同時按 <kbd>電源鍵</kbd>＋<kbd>音量下</kbd>（各品牌略有不同），截圖會存在相簿。截完切回這個分頁，點發亮的格子選圖。",
  windows: "按 <kbd>Win</kbd>＋<kbd>Shift</kbd>＋<kbd>S</kbd>，拖曳框出要截的範圍。截完回到這頁按 <kbd>Ctrl</kbd>＋<kbd>V</kbd>，圖就會貼進發亮的格子。",
  mac: "按 <kbd>⌘</kbd>＋<kbd>Shift</kbd>＋<kbd>Control</kbd>＋<kbd>4</kbd>，拖曳框出要截的範圍。截完回到這頁按 <kbd>⌘</kbd>＋<kbd>V</kbd>，圖就會貼進發亮的格子。",
};

const TASKS = [
  {
    letter: "A", title: "總覽與基本資訊", max: 2,
    rule: () => "從最上面深色的總覽卡（「坤造／乾造 … 出生」）開始，截到「基本資訊」最下面的「起運時間」。一張截不完就分兩張截，上傳時兩張一起選。",
    img: ["img/basic1.jpg", "img/basic2.jpg"],
    caps: ["第 1 張：深色總覽卡", "第 2 張：基本資訊"],
  },
  {
    letter: "B", title: "八字四柱", max: 2,
    rule: () => isPhone()
      ? "從「八字四柱」標題截到「神煞」那一列，下面的「留意」提示不用截。手機一張截不完就往下滑，分兩張截，上傳時兩張一起選。"
      : "從「八字四柱」標題截到「神煞」那一列，下面的「留意」提示不用截。一張截不完可以分兩張。",
    img: "img/pillars.jpg",
  },
  {
    letter: "C", title: "大運流年", max: MAX_PIECES,
    rule: () => isPhone()
      ? "截「大運流年」標題和下面那一排干支卡片，折線圖和流年不用截。手機直拿時卡片會被擠窄、字看不完整，建議把手機轉成橫向再截；還是截不完可以分 2 張，上傳時一起選。"
      : "只要截上半部：從「大運流年」標題截到那一排干支卡片（9 步大運），下面的折線圖和流年不用截。",
    img: "img/dayun.jpg",
  },
];

const activeIndex = () => state.files.findIndex((f) => !f.length);

function showNotice(html, kind = "info") {
  const box = $("#uploadNotice");
  box.hidden = false;
  box.className = `notice${kind === "error" ? " error" : ""}`;
  box.innerHTML = html;
}

function exampleHtml(t, i) {
  if (Array.isArray(t.img)) {
    return `<div class="pieces two">${t.img.map((src, k) => `<figure><img src="${src}" alt="${t.title}的範例截圖，${t.caps[k]}" loading="lazy"><figcaption>${t.caps[k]}</figcaption></figure>`).join("")}</div>
      <p class="rule-text" style="margin-top: 6px">金色框起來的範圍就是要截的；螢幕夠高的話，一張截完也可以。</p>`;
  }
  return `<figure class="figure"><img src="${t.img}" alt="${t.title}區塊的範例截圖，金色框是要截的範圍" loading="lazy"><figcaption>範例：金色框起來的範圍就是要截的</figcaption></figure>`;
}

function dropHtml(t, i) {
  const files = state.files[i];
  const input = `<input type="file" accept="image/png,image/jpeg,image/webp" ${t.max > 1 ? "multiple" : ""} data-slot="${i}" aria-label="上傳${t.title}截圖${t.max > 1 ? `，可選 1 到 ${t.max} 張` : ""}">`;
  if (files.length) {
    return `<label class="drop">${input}
      <div class="thumbs">${files.map((f) => `<img src="${f.url}" alt="">`).join("")}</div>
      <span class="big">✓ 已附上${files.length > 1 ? ` ${files.length} 張，會自動拼成一張` : ""}</span>
      <span class="redo">選錯了？點這裡重新選</span></label>
      ${t.max > 1 && files.length < t.max && !isPhone() && i < 2 ? `<button class="link" type="button" data-append="${i}">${state.appendTo === i ? "好，請按 Ctrl＋V／⌘＋V 貼上第 2 張" : "還有第 2 張？點這裡再貼一張"}</button>` : ""}`;
  }
  const hint = isPhone() ? "從相簿選擇" : "點這裡選檔案，或把圖拖進來、按 Ctrl＋V 貼上";
  return `<label class="drop">${input}
    <span class="big">${t.max > 1 ? `選擇截圖（可選 1 到 ${t.max} 張）` : "選擇截圖"}</span>
    <span class="small">${hint}</span></label>`;
}

function renderStep2() {
  const active = activeIndex();
  const done = state.files.filter((f) => f.length).length;

  $$("#deviceSeg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.dev === state.device)));
  $("#deviceHow").innerHTML = HOW[state.device];

  $("#tasks").innerHTML = TASKS.map((t, i) => {
    const cls = state.files[i].length ? "done" : i === active ? "active" : "waiting";
    const label = cls === "done" ? "✓ 完成" : cls === "active" ? "現在截這張" : "等一下";
    return `<article class="task ${cls}" id="task${i}">
      <div class="head"><span class="letter">${t.letter}.</span><h3>${t.title}</h3><span class="state">${label}</span></div>
      <p class="rule-text">${t.rule()}</p>
      ${exampleHtml(t, i)}
      ${dropHtml(t, i)}
    </article>`;
  }).join("");

  $("#doneCount").textContent = done;
  const btn = $("#startBtn");
  btn.disabled = done < 3 || state.extracting;
  btn.innerHTML = state.extracting ? "讀取中…" : done === 3 ? '開始解讀 <span aria-hidden="true">→</span>' : "三張都附上後即可解讀";

  const t = TASKS[active];
  $("#todo2").innerHTML = state.extracting
    ? todo({ now: "請稍候", what: "AI 正在讀你的截圖…", sub: retryNote.extract || "大約 10 秒，讀完會直接帶你到結果。" })
    : active === -1 && state.extractFailed
      ? todo({
          now: "需要你處理",
          what: "換掉有問題的截圖，再按一次「開始解讀」",
          sub: "原因寫在下面。點已附上的格子就能重新選圖。",
          acts: `<button class="btn-dark" type="button" data-go>再試一次 <span aria-hidden="true">→</span></button>`,
        })
    : active === -1
      ? todo({ what: "三張都好了，開始解讀", acts: `<button class="btn-dark" type="button" data-go>開始解讀 <span aria-hidden="true">→</span></button>` })
      : todo({
          now: `現在請你・第 ${active + 1} 張，共 3 張`,
          what: `回到算命網截「${t.title}」，再傳到下面發亮的格子`,
          sub: active === 0 ? "總覽卡和基本資訊一張截不完的話，分兩張截、一起上傳。" : active === 1 && isPhone() ? "八字四柱手機一張截不完的話，分兩張截、一起上傳。" : active === 2 && isPhone() ? "手機建議轉橫向截，卡片上的字才看得完整。" : "下面有範例，金色框起來的範圍就是要截的。",
          acts: `<button class="btn-line" type="button" data-jump="${active}">看範例並上傳 <span aria-hidden="true">↓</span></button>`,
        });
}

function addFiles(i, list) {
  const imgs = [...list].filter((f) => /^image\/(png|jpeg|webp)$/.test(f.type));
  if (!imgs.length) {
    showNotice("<b>這個檔案不能用</b><span>請選 PNG、JPG 或 WebP 格式的截圖。</span>", "error");
    return;
  }
  $("#uploadNotice").hidden = true;
  state.extractFailed = false;
  state.files[i].forEach((f) => URL.revokeObjectURL(f.url));
  const take = imgs.slice(-TASKS[i].max);
  state.files[i] = take.map((f) => ({ file: f, url: URL.createObjectURL(f) }));
  renderStep2();
  const next = activeIndex();
  if (next !== -1) $(`#task${next}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  else $(".dock").scrollIntoView({ behavior: "smooth", block: "end" });
}

document.addEventListener("change", (e) => {
  const input = e.target.closest("input[data-slot]");
  if (input) addFiles(Number(input.dataset.slot), input.files);
});
document.addEventListener("dragover", (e) => {
  const d = e.target.closest(".drop");
  if (!d) return;
  e.preventDefault();
  d.classList.add("over");
});
document.addEventListener("dragleave", (e) => e.target.closest(".drop")?.classList.remove("over"));
document.addEventListener("drop", (e) => {
  const input = e.target.closest(".drop")?.querySelector("input[data-slot]");
  if (!input) return;
  e.preventDefault();
  addFiles(Number(input.dataset.slot), e.dataTransfer.files);
});
// 電腦截圖後直接貼上：放進目前發亮的格子；大運表連續貼上會累加
document.addEventListener("paste", (e) => {
  if (currentView() !== "step2" || state.extracting) return;
  const files = [...(e.clipboardData?.files || [])];
  const i = activeIndex();
  if (!files.length) return;
  if (i === -1) {
    // 三格都滿了：繼續貼的圖當作大運的下一段
    if (state.files[2].length < MAX_PIECES) addFiles(2, [...state.files[2].map((f) => f.file), ...files]);
    return;
  }
  // 第一格按了「再加一張」：這次貼上的圖補進第一格（總覽卡＋基本資訊分兩段截）
  if (state.appendTo === 0 || state.appendTo === 1) {
    const slot = state.appendTo;
    state.appendTo = null;
    addFiles(slot, [...state.files[slot].map((f) => f.file), ...files]);
    return;
  }
  addFiles(i, TASKS[i].max > 1 ? [...state.files[i].map((f) => f.file), ...files] : files);
});

document.addEventListener("click", (e) => {
  const dev = e.target.closest("[data-dev]");
  if (dev) {
    state.device = dev.dataset.dev;
    renderStep2();
  }
  const append = e.target.closest("[data-append]");
  if (append) {
    state.appendTo = Number(append.dataset.append);
    renderStep2();
  }
  const jump = e.target.closest("[data-jump]");
  if (jump) $(`#task${jump.dataset.jump}`).scrollIntoView({ behavior: "smooth", block: "start" });
  if (e.target.closest("[data-go]") || e.target.closest("#startBtn")) startExtract();
});

async function startExtract() {
  if (state.extracting || activeIndex() !== -1) return;
  state.extracting = true;
  state.extractFailed = false;
  $("#uploadNotice").hidden = true;
  renderStep2();
  window.scrollTo({ top: 0, behavior: "smooth" });

  try {
    const slots = [state.files[0].map((f) => f.file), state.files[1].map((f) => f.file), state.files[2].map((f) => f.file)];
    const images = await prepareImages(slots);
    const [{ ok, data }] = await Promise.all([postWithRetry("/extract", { images }, "extract", [5000, 10000], renderStep2), kbReady]);

    if (!ok) {
      state.extractFailed = true;
      showNotice(`<b>讀取失敗</b><span>${esc(data.error || "請稍後再試")}</span>`, "error");
      return;
    }
    const problems = validateChart(state.kb, data);
    if (problems.length) {
      state.extractFailed = true;
      showNotice(
        `<b>有幾個地方 AI 可能讀錯了</b>
         <span>請對照下面的範例，確認每張截圖放在對應的格子、範圍完整清楚，換掉有問題的那張，再按一次「開始解讀」。</span>
         <ul>${problems.slice(0, 6).map((p) => `<li>${esc(p)}</li>`).join("")}</ul>`,
        "error"
      );
      return;
    }

    state.chart = data;
    state.analysis = analyzeChart(state.kb, data);
    state.reading = null;
    state.readingStatus = "idle";
    state.dayunTexts = null;
    state.dayunStatus = "idle";
    state.term = "日主";
    state.dayunIndex = null;
    state.coachSeen = false;
    state.seen = { reading: false, luck: false };
    state.toasted = { reading: false, luck: false };
    save();
    startInterpret();
    startDayun();
    location.hash = "#chart";
  } catch (err) {
    state.extractFailed = true;
    showNotice(`<b>連線失敗</b><span>${esc(err.message)}，請確認網路後再試一次。</span>`, "error");
  } finally {
    state.extracting = false;
    renderStep2();
  }
}

// ---------- 背景解讀與進度 ----------

// 解讀進度：AI 不會回報真正的進度，依經過時間估算，最多到 95%，完成時才跳到 100%
// 一般約 10 到 30 秒：10 秒約 60%、20 秒約 82%、30 秒約 90%
const progress = { interpret: null, dayun: null }; // { start, done }
let progressTimer = null;

function progressValue(key) {
  const p = progress[key];
  if (!p) return 0;
  if (p.done) return 100;
  const t = (performance.now() - p.start) / 1000;
  return Math.min(95, Math.round(95 * (1 - Math.exp(-t / 10))));
}

// 結果頁分頁標籤的狀態：reading＝三大主題（/interpret），luck＝大運流年（/interpret＋/dayun）
function tabState(key) {
  const pctOf = (status, k) => (status === "done" ? 100 : progressValue(k));
  if (key === "reading") {
    if (state.readingStatus === "error") return { kind: "error" };
    if (state.readingStatus === "done") return { kind: "done" };
    return { kind: "loading", pct: pctOf(state.readingStatus, "interpret") };
  }
  if (state.readingStatus === "error" || state.dayunStatus === "error") return { kind: "error" };
  if (state.readingStatus === "done" && state.dayunStatus === "done") return { kind: "done" };
  return { kind: "loading", pct: Math.min(pctOf(state.readingStatus, "interpret"), pctOf(state.dayunStatus, "dayun")) };
}

function paintProgress() {
  $$("[data-progress]").forEach((el) => {
    const v = progressValue(el.dataset.progress);
    $(".n", el).textContent = v;
    $(".fill", el).style.width = `${v}%`;
    el.setAttribute("aria-valuenow", v);
    const msg = $(".msg-text", el);
    if (msg) msg.textContent = retryNote[el.dataset.progress] || "解讀中…";
  });
  $$("[data-tabpct]").forEach((el) => (el.textContent = tabState(el.dataset.tabpct).pct ?? 100));
}

function startProgress(key) {
  progress[key] = { start: performance.now(), done: false };
  if (!progressTimer) progressTimer = setInterval(paintProgress, 200);
}

async function finishProgress(key, ok) {
  if (ok) {
    progress[key].done = true;
    paintProgress();
    await sleep(400); // 讓使用者看到 100% 再換成解讀內容
  }
  progress[key] = null;
  if (!progress.interpret && !progress.dayun) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
}

async function startInterpret() {
  if (!state.chart || state.readingStatus === "loading") return;
  state.readingStatus = "loading";
  startProgress("interpret");
  rerenderResults();
  try {
    const res = await postWithRetry("/interpret", { chart: state.chart, analysis: state.analysis }, "interpret", [5000, 10000, 20000], paintProgress);
    const { ok, data } = res;
    state.readingBusy = isBusy(res);
    if (!ok || !Array.isArray(data.cards)) throw new Error(data.error || "解讀失敗");
    await finishProgress("interpret", true);
    state.reading = data;
    state.readingStatus = "done";
    save();
  } catch (err) {
    await finishProgress("interpret", false);
    state.readingStatus = "error";
    state.readingError = err.message;
  }
  rerenderResults();
  notifyReady();
}

// 目前以外的大運，和主要解讀同時在背景產生
async function startDayun() {
  if (!state.chart || state.dayunStatus === "loading") return;
  state.dayunStatus = "loading";
  startProgress("dayun");
  rerenderResults();
  try {
    const { ok, data } = await postWithRetry("/dayun", { chart: state.chart, analysis: state.analysis }, "dayun", [5000, 10000, 20000], paintProgress);
    if (!ok || !Array.isArray(data.steps)) throw new Error(data.error || "大運解讀失敗");
    await finishProgress("dayun", true);
    state.dayunTexts = Object.fromEntries(data.steps.map((x) => [x.start_year, x]));
    state.dayunStatus = "done";
    save();
  } catch {
    await finishProgress("dayun", false);
    state.dayunStatus = "error";
  }
  rerenderResults();
  notifyReady();
}

function rerenderResults() {
  const view = currentView();
  if (view === "reading") renderReading();
  if (view === "luck") renderLuck();
  if (RESULT_VIEWS.includes(view)) renderTop(view);
}

// 解讀完成、但使用者不在那一頁時，跳出通知
function notifyReady() {
  const view = currentView();
  if (!RESULT_VIEWS.includes(view)) return;
  for (const key of ["reading", "luck"]) {
    if (state.toasted[key] || tabState(key).kind !== "done") continue;
    state.toasted[key] = true;
    if (view === key) continue;
    const name = key === "reading" ? "三大主題" : "大運流年";
    const toast = $("#toast");
    toast.innerHTML = `<span>${name}的解讀好了</span><a href="#${key}">去看看 →</a>`;
    toast.hidden = false;
    clearTimeout(notifyReady.timer);
    notifyReady.timer = setTimeout(() => (toast.hidden = true), 6000);
  }
}
$("#toast").addEventListener("click", () => ($("#toast").hidden = true));

function readingPlaceholder(key = "interpret") {
  if (key === "interpret" && state.readingStatus === "error") {
    return `<div class="notice error"><b>解讀暫時失敗</b><span>${esc(state.readingError)}${state.readingBusy ? "（已自動重試 3 次）。Google 的 AI 伺服器暫時忙線，過一兩分鐘再按下面的按鈕試試。" : ""}</span>
      <div><button class="btn-line" type="button" data-retry>重新產生解讀</button></div></div>`;
  }
  const v = progressValue(key);
  return `<div class="progress" data-progress="${key}" role="progressbar" aria-label="解讀進度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${v}">
    <span class="pct"><span class="n">${v}</span><small>%</small></span>
    <div class="track"><div class="fill" style="width: ${v}%"></div></div>
    <span class="msg"><span class="loading-dot"></span><span class="msg-text">${retryNote[key] || "解讀中…"}</span></span>
  </div>`;
}

document.addEventListener("click", (e) => {
  if (e.target.closest("[data-retry]")) startInterpret();
  if (e.target.closest("[data-retry-dayun]")) startDayun();
});

// ---------- 結果頁上方：分頁標籤＋「現在請你」 ----------

function tabsHtml(view) {
  const status = (key) => {
    if (!key) return `<span class="s ready">✓ 已完成</span>`;
    const st = tabState(key);
    if (st.kind === "error") return `<span class="s">暫時失敗，點進去重試</span>`;
    if (st.kind === "loading") return `<span class="s"><span class="loading-dot" style="margin: 0"></span>解讀中 <span data-tabpct="${key}">${st.pct}</span>%</span>`;
    const isNew = !state.seen[key] && view !== key;
    return `<span class="s ready">${isNew ? '<span class="new"></span>' : ""}✓ 已完成${isNew ? "・還沒看" : ""}</span>`;
  };
  const tab = (v, name, key) => `<a href="#${v}"${v === view ? ' aria-current="page"' : ""}><span class="t">${name}</span>${status(key)}</a>`;
  return `<nav class="rtabs" aria-label="結果頁面">${tab("chart", "命盤", null)}${tab("reading", "三大主題", "reading")}${tab("luck", "大運流年", "luck")}</nav>`;
}

function resultTodo(view) {
  const rd = tabState("reading").kind;
  if (view === "chart") {
    return todo({
      what: "點虛線的字，旁邊會出現白話解釋",
      sub: rd === "done" ? "三大主題的解讀已經好了，看完命盤就去下一頁。" : rd === "error" ? "三大主題的解讀暫時失敗，可以到下一頁重試。" : "AI 同時在寫三大主題的解讀，好了會通知你。",
      acts: `<a class="btn-dark" href="#reading">下一頁：三大主題 <span aria-hidden="true">→</span></a>`,
    });
  }
  if (view === "reading") {
    if (rd === "loading") {
      return todo({
        now: "請稍候",
        what: `AI 正在寫你的解讀（<span data-tabpct="reading">${tabState("reading").pct}</span>%）`,
        sub: retryNote.interpret ? "AI 目前人多，正在自動重試，請再等一下。可以先回命盤頁點點看。" : "大約 10 到 30 秒，好了會自動出現。可以先回命盤頁點點看。",
        acts: `<a class="btn-line" href="#chart">← 先看命盤</a>`,
      });
    }
    if (rd === "error") return todo({ what: "解讀暫時失敗，按下面的「重新產生解讀」再試一次" });
    return todo({
      what: "讀讀看 AI 為你寫的三個面向",
      sub: "最後一頁是每十年一步的大運。",
      acts: `<a class="btn-dark" href="#luck">下一頁：大運流年 <span aria-hidden="true">→</span></a>`,
    });
  }
  return todo({
    what: "點任一步大運，看那十年的說明",
    sub: "金色標記是你現在所在的十年；下方是今年的流年。",
    acts: `<a class="btn-line" href="#cover">看完了，回到封面</a>`,
  });
}

function renderTop(view) {
  // 解讀完成後真的看過，才拿掉分頁上的「還沒看」
  if (view !== "chart" && tabState(view).kind === "done") state.seen[view] = true;
  $(`[data-rtop="${view}"]`).innerHTML = `${tabsHtml(view)}<div class="todo">${resultTodo(view)}</div>`;
}

// ---------- 結果：命盤 ----------

const WX_ROLE = { 生我: "印星", 同我: "比劫", 我生: "食傷", 我剋: "財星", 剋我: "官殺" };

function glossaryFor(term) {
  const kb = state.kb;
  const a = state.analysis;
  const inChart = termInChart(kb, state.chart, a, term);
  if (term === "日主") {
    const t = kb.tiangan[a.day_master.stem];
    return {
      title: "日主",
      body: kb.glossary["日主"],
      inChart: `${inChart}民間常把${a.day_master.stem}比喻成「${t.image}」，象徵${t.keywords.join("、")}。`,
    };
  }
  if (term === "命格") {
    const key = Object.keys(kb.mingge.map).find((k) => k === a.ming_ge || (kb.mingge.map[k].alias || []).includes(a.ming_ge));
    return { title: "命格", body: kb.glossary["命格"], inChart: key ? `${inChart}${kb.mingge.map[key].theme}。` : inChart };
  }
  if (term === "身強／身弱") return { title: a.strength, body: kb.glossary["身強／身弱"], inChart };
  const m = kb.shishen.meanings[term];
  if (m) {
    return {
      title: term,
      body: `${term}是十神之一，關鍵字是${m.keywords.join("、")}。${m.personality}；在學業工作上，${m.career}；在人際上，${m.relationship}。`,
      inChart,
    };
  }
  return { title: term, body: kb.glossary[term] || "", inChart };
}

function termBtn(term, label, big = false) {
  const on = state.term === term;
  // 第一次進命盤頁：「日主」閃爍並提示虛線字可以點
  const coach = big && term === "日主" && !state.coachSeen;
  return `<button type="button" class="term${big ? " big" : ""}${coach ? " coach" : ""}" data-term="${esc(term)}" aria-pressed="${on}">${esc(label)}${coach ? '<span class="bubble">點點看！虛線的字都能點，解釋會出現在旁邊。</span>' : ""}</button>`;
}

function renderChart() {
  const { chart, analysis: a, kb } = state;
  if (!kb) return kbReady.then(renderChart);
  const g = glossaryFor(state.term);
  const order = ["年柱", "月柱", "日柱", "時柱"];
  const pillars = order.map((pos) => chart.pillars.find((p) => p.position === pos));
  const isDay = (p) => p.position === "日柱";
  const dayCls = (p) => (isDay(p) ? " day" : "");
  const genderLabel = chart.basic.gender === "女" ? "坤造" : "乾造";

  $("#chartView").innerHTML = `
    <div class="head-row">
      <div>
        <span class="kicker">Step three — Your chart</span>
        <h1 class="h1">你的命盤<span class="dot">。</span></h1>
      </div>
      <span class="chip">✓ 干支與十神檢查通過</span>
    </div>

    <div class="facts">
      <div><span class="k">日主</span>${termBtn("日主", chart.basic.day_master, true)}</div>
      <div><span class="k">命格</span>${termBtn("命格", chart.basic.ming_ge, true)}</div>
      <div><span class="k">強弱</span>${termBtn("身強／身弱", a.strength, true)}</div>
      <div><span class="k">性別・生肖</span><span class="v">${genderLabel}・${esc(chart.basic.zodiac)}</span></div>
    </div>

    <div class="chart-area">
      <div class="pillars-scroll">
        <div class="pillars" role="table" aria-label="四柱">
          <div class="colname" style="border-top: 0"></div>
          ${pillars.map((p) => `<div class="colname${dayCls(p)}">${p.position}</div>`).join("")}

          <div class="rowname">主星</div>
          ${pillars.map((p) => `<div class="${dayCls(p).trim()}">${isDay(p) ? termBtn("日主", "日主") : termBtn(computeShishen(kb, a.day_master.stem, p.stem), computeShishen(kb, a.day_master.stem, p.stem))}</div>`).join("")}

          <div class="rowname">天干</div>
          ${pillars.map((p) => `<div class="${dayCls(p).trim()}" style="padding-top: 18px"><span class="char stem">${esc(p.stem)}</span><span class="wx stem">${kb.tiangan[p.stem].wuxing}</span></div>`).join("")}

          <div class="rowname nobar">地支</div>
          ${pillars.map((p) => `<div class="nobar${dayCls(p)}" style="padding-bottom: 18px"><span class="char branch">${esc(p.branch)}</span><span class="wx">${kb.dizhi[p.branch].wuxing}</span></div>`).join("")}

          <div class="rowname last">藏干</div>
          ${pillars.map((p) => `<div class="last${dayCls(p)}">${kb.dizhi[p.branch].canggan.map((h) => {
            const ss = computeShishen(kb, a.day_master.stem, h);
            return termBtn(ss, `${h}・${ss}`);
          }).join("")}</div>`).join("")}
        </div>
      </div>

      <aside class="glossary" aria-live="polite">
        <span style="display: flex; align-items: baseline; gap: 10px"><span class="label gold">名詞解釋</span><span class="en">Glossary</span></span>
        <h2>${esc(g.title)}</h2>
        <p>${esc(g.body)}</p>
        ${g.inChart ? `<div class="mine"><span class="label">在你的命盤裡</span><p style="font-size: 15px">${esc(g.inChart)}</p></div>` : ""}
        <span class="src">來源：命理知識庫（出處見 data/bazi_knowledge.json）</span>
      </aside>
    </div>`;
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-term]");
  if (!btn) return;
  state.term = btn.dataset.term;
  state.coachSeen = true;
  renderChart();
  const aside = $(".glossary");
  if (aside && window.innerWidth < 900) aside.scrollIntoView({ behavior: "smooth", block: "start" });
});

// ---------- 結果：三大主題 ----------

function renderReading() {
  const { chart, analysis: a } = state;
  const r = state.reading;
  const topics = ["性格", "學業事業", "感情人際"];
  const cardFor = (t) => r?.cards?.find((c) => c.topic === t);

  const cards = topics.map((t, i) => {
    const c = cardFor(t);
    const head = `<span class="top"><span class="label">${t}</span></span>`;
    if (!c) return `<article class="card">${head}${readingPlaceholder("interpret")}</article>`;
    return `<article class="card">${head}
      <h2>${esc(c.headline)}</h2>
      <p>${esc(c.detail)}</p>
      <p class="advice"><b>建議</b>　${esc(c.advice)}</p>
      ${c.basis?.length ? `<span class="src" style="font-size: 12px; color: var(--muted); letter-spacing: .06em">依據：${c.basis.map(esc).join("、")}</span>` : ""}
    </article>`;
  }).join("");

  const kw = (t) => esc(cardFor(t)?.keyword || "…");
  $("#readingView").innerHTML = `
    <div class="hero tight">
      <span style="display: flex; flex-wrap: wrap; align-items: baseline; gap: 16px"><span class="kicker">Step three — The reading</span><span class="label gold" style="letter-spacing: .2em">${esc(chart.basic.day_master)}日主・${esc(chart.basic.ming_ge)}・${esc(a.strength)}</span></span>
      <h1 class="h1">AI 為你讀出的三個面向<span class="dot">。</span></h1>
    </div>
    <div class="cards">${cards}</div>

    <div class="share">
      <div class="share-card" role="img" aria-label="分享圖預覽">
        <span class="small">八字 × AI</span>
        <span class="t">命盤解讀</span>
        <div class="rule2"></div>
        <span class="who">${esc(chart.basic.day_master)}<span class="dot">・</span>${esc(chart.basic.ming_ge)}</span>
        <div class="themes">
          <span><b>性格</b>　${kw("性格")}</span>
          <span><b>學業事業</b>　${kw("學業事業")}</span>
          <span><b>感情人際</b>　${kw("感情人際")}</span>
        </div>
        <div class="wx">
          <span>我是<span class="self">${esc(selfWuxing())}</span>屬性</span>
          <span>旺我${a.wangwo.map((w) => `<span class="on">${w}</span>`).join("")}</span>
          <span>剋我${a.kewo.map((w) => `<span class="off">${w}</span>`).join("")}</span>
        </div>
        <span class="foot">AI 生成・僅供娛樂參考</span>
      </div>
      <div class="share-text">
        <span style="display: flex; align-items: baseline; gap: 10px"><span class="label gold">分享</span><span class="en">Share your issue</span></span>
        <h2>把你的這一期<br>傳給朋友<span class="dot">。</span></h2>
        <p class="lede" style="font-size: 16px; max-width: 460px">命盤重點、三大主題，以及你自己、「旺我」與「剋我」的五行屬性，整理成一張小封面。和朋友對照彼此的日主屬性，看看誰是你的貴人。</p>
        ${state.readingStatus === "done" && r?.cards
          ? `<button class="btn-dark" type="button" data-share style="align-self: flex-start">${isPhone() ? "儲存分享圖" : "下載分享圖"}</button>`
          : `<button class="btn-dark" type="button" disabled style="align-self: flex-start">解讀完成後即可下載</button>`}
        <span class="share-msg" role="status" style="font-size: 13px; color: var(--muted)"></span>
      </div>
    </div>`;
}

// 本人的五行屬性＝日主天干的五行
function selfWuxing() {
  const stem = state.chart.pillars.find((p) => p.position === "日柱").stem;
  return state.kb?.tiangan?.[stem]?.wuxing || state.chart.basic.day_master.slice(-1);
}

// ---------- 結果：大運流年 ----------

function wuxingText(list) {
  const strength = state.analysis.strength;
  return list
    .map((w) => `${w.wuxing}屬於「${WX_ROLE[w.relation]}」，對${strength}的你${w.favorable ? "較有幫助" : "較為消耗"}`)
    .join("；");
}

function renderLuck() {
  const a = state.analysis;
  const r = state.reading;
  const steps = a.dayun_steps || [];
  const currentIdx = steps.findIndex((d) => d.is_current);
  if (state.dayunIndex === null) state.dayunIndex = currentIdx >= 0 ? currentIdx : 0;
  const sel = steps[state.dayunIndex];
  const thisYear = a.liunian.year;

  const row = steps.map((d, i) => `
    <button type="button" class="dy${d.is_current ? " now" : ""}" data-dayun="${i}" aria-pressed="${i === state.dayunIndex}">
      <span class="age">${d.start_age} 歲${d.is_current ? "・目前" : ""}</span>
      <span class="gz">${esc(d.stem + d.branch)}</span>
      <span class="god">${esc(d.shishen)}</span>
      <span class="yrs">${d.start_year}–${d.end_year}</span>
    </button>`).join("");

  let body;
  if (sel?.is_current) {
    body = r?.dayun
      ? `<h3>${esc(r.dayun.headline)}</h3><p>${esc(r.dayun.detail)}</p><p class="advice"><b>建議</b>　${esc(r.dayun.advice || "")}</p><span class="src">由 Gemini 依命盤與知識庫生成</span>`
      : readingPlaceholder("interpret");
  } else if (sel) {
    const t = state.dayunTexts?.[sel.start_year];
    if (t) {
      body = `<h3>${esc(t.headline)}</h3><p>${esc(t.detail)}</p><p class="advice"><b>建議</b>　${esc(t.advice)}</p><span class="src">由 Gemini 依命盤與知識庫生成</span>`;
    } else if (state.dayunStatus === "error") {
      // AI 失敗時先顯示知識庫整理的內容，並提供重試
      body = `<h3>${esc(sel.headline)}</h3><p>${esc(sel.summary)}</p>
        <div class="notice error"><span>這一步的 AI 解讀暫時無法產生，上面是依知識庫整理的簡要說明。</span>
        <div><button class="btn-line" type="button" data-retry-dayun>重新產生大運解讀</button></div></div>`;
    } else {
      body = readingPlaceholder("dayun");
    }
  }

  const years = sel ? Array.from({ length: sel.end_year - sel.start_year + 1 }, (_, k) => sel.start_year + k) : [];
  const ln = a.liunian;
  const lnRelations = [
    ...(a.suiyun_binglin ? [`歲運並臨：流年與大運同為${ln.stem}${ln.branch}`] : []),
    ...a.relations.liunian.map((x) => `${x.name}（${x.between}）`),
    `流年五行：${wuxingText(ln.wuxing)}`,
  ];

  $("#luckView").innerHTML = `
    <div class="hero tight">
      <span class="kicker">Step three — Decades &amp; years</span>
      <h1 class="h1">人生的十年一步<span class="dot">。</span></h1>
      <p class="lede">大運每十年換一步，流年則是每一年的變化。</p>
    </div>

    <div class="dayun-scroll"><div class="dayun-row">${row}</div></div>
    ${sel ? `<div class="dy-detail">
      <div class="side">
        <span class="en">${esc(sel.period_text)}</span>
        <span class="gz">${esc(sel.stem + sel.branch)}</span>
        <span class="label gold" style="letter-spacing: .2em">${esc(sel.shishen)}運</span>
      </div>
      <div class="body">${body}</div>
    </div>` : `<p class="lede">今年不在截圖的大運範圍內。</p>`}

    <div class="years-area">
      <div class="years">
        <span style="display: flex; align-items: baseline; gap: 10px"><span class="label">${sel ? `${esc(sel.stem + sel.branch)}運的流年` : "這步大運的流年"}</span><span class="en">${sel ? `${sel.start_year}–${sel.end_year}` : ""}</span>${sel && !sel.is_current && currentIdx >= 0 ? `<button class="btn-line" type="button" data-dayun="${currentIdx}" style="margin-left: auto; min-height: 36px; padding: 0 14px; font-size: 13px">回到目前大運</button>` : ""}</span>
        <div class="years-grid">${years.map((y) => `<div class="${y === thisYear ? "this" : ""}"><span class="y">${y}${y === thisYear ? " 今年" : ""}</span><span class="g">${ganzhiOfYear(y)}</span></div>`).join("")}</div>
      </div>
      <div class="ln">
        <span style="display: flex; flex-wrap: wrap; align-items: baseline; gap: 10px"><span class="label gold">${ln.year} 流年</span><span class="label">${esc(ln.stem + ln.branch)}・${esc(ln.shishen)}</span></span>
        ${r?.liunian ? `<h2>${esc(r.liunian.headline)}</h2>` : ""}
        <div class="relations"><span class="label">程式偵測到的命盤關係</span><ul>${lnRelations.map((t) => `<li>${esc(t)}</li>`).join("")}</ul></div>
        ${r?.liunian ? `<p>${esc(r.liunian.detail)}</p><p class="advice"><b>建議</b>　${esc(r.liunian.advice || "")}</p>` : readingPlaceholder("interpret")}
      </div>
    </div>`;
}

// 分享圖：用 Canvas 畫成 PNG，手機叫出分享選單、電腦直接下載
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-share]");
  if (!btn || btn.disabled) return;
  const msg = btn.parentElement.querySelector(".share-msg");
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "產生中…";
  try {
    const { chart } = state;
    const a = state.analysis;
    const kw = (t) => state.reading.cards.find((c) => c.topic === t)?.keyword || "";
    const blob = await makeShareImage({
      dayMaster: chart.basic.day_master,
      mingGe: chart.basic.ming_ge,
      self: selfWuxing(),
      themes: [["性格", kw("性格")], ["學業事業", kw("學業事業")], ["感情人際", kw("感情人際")]],
      wangwo: a.wangwo,
      kewo: a.kewo,
    });
    await saveShareImage(blob, `命盤解讀-${chart.basic.day_master}.png`, isPhone());
    if (msg) msg.textContent = isPhone() ? "" : "已下載，可以在「下載」資料夾找到。";
  } catch (err) {
    if (msg) msg.textContent = `分享圖產生失敗：${err.message}`;
  }
  btn.disabled = false;
  btn.textContent = label;
});

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-dayun]");
  if (!btn) return;
  state.dayunIndex = Number(btn.dataset.dayun);
  renderLuck();
});

// ---------- 啟動 ----------

restore();
window.addEventListener("hashchange", route);
route();
kbReady.then(() => {
  const view = (location.hash || "").slice(1);
  if (["chart", "reading", "luck"].includes(view)) route();
  if (state.chart && !state.reading) startInterpret();
  if (state.chart && !state.dayunTexts) startDayun();
});
