// 命盤解讀站：單頁式網站主程式
// 流程：上傳三張截圖 → /extract 擷取 → 知識庫檢查 → 程式計算 → 背景呼叫 /interpret 解讀
// 大運流年可以分 1 到 4 張截，上傳前會在瀏覽器拼成一張（見 upload.js）
import { WORKER_URL, KNOWLEDGE_URL } from "./config.js";
import { validateChart, analyzeChart, ganzhiOfYear, computeShishen, termInChart } from "./chart.js";
import { prepareImages, MAX_PIECES } from "./upload.js";

// ---------- 狀態 ----------

const STORE_KEY = "bazi-session-v1";
const state = {
  kb: null,
  files: [null, null, null], // 第三格是 File 陣列（大運流年的分段截圖）
  chart: null,
  analysis: null,
  reading: null,
  readingStatus: "idle", // idle | loading | done | error
  readingError: "",
  dayunTexts: null, // { [start_year]: { headline, detail, advice } }
  dayunStatus: "idle",
  term: "日主",
  dayunIndex: null,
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
    }
  } catch {}
}

const kbReady = fetch(KNOWLEDGE_URL).then((r) => r.json()).then((kb) => (state.kb = kb));

// ---------- 小工具 ----------

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 路由 ----------

const RESULT_VIEWS = ["chart", "reading", "luck"];
const STEP_NAMES = ["排盤", "截圖", "上傳", "看結果"];
const STEP_LINKS = ["#step1", "#step2", "#step3", "#chart"];

function route() {
  let view = (location.hash || "#cover").slice(1);
  if (!$(`[data-view="${view}"]`)) view = "cover";
  if (RESULT_VIEWS.includes(view) && !state.chart) {
    showNotice("請先上傳三張截圖，才能看到結果。", "info");
    view = "step3";
    history.replaceState(null, "", "#step3");
  }

  $$("[data-view]").forEach((s) => (s.hidden = s.dataset.view !== view));
  const section = $(`[data-view="${view}"]`);
  const step = Number(section.dataset.step || 0);

  $("#masthead").hidden = view === "cover";
  $("#steps").innerHTML = STEP_NAMES.map((name, i) => {
    const n = i + 1;
    const current = n === step ? ' aria-current="step"' : "";
    const reachable = n <= 3 || state.chart;
    const inner = `<span class="num">STEP ${n}</span><span class="name">${name}</span>`;
    return `<li>${reachable ? `<a href="${STEP_LINKS[i]}"${current}>${inner}</a>` : `<span class="step"${current}>${inner}</span>`}</li>`;
  }).join("");
  $("#subnav").hidden = step !== 4;
  $$("#subnav a").forEach((a) => {
    if (a.getAttribute("href") === `#${view}`) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });

  $("#pageNo").textContent = `p. ${section.dataset.page}`;
  $("#footNote").textContent = view === "luck"
    ? "干支、十神與合沖關係由程式依規則計算；說明文字由 Gemini 生成，僅供娛樂參考"
    : view === "reading"
      ? "本解讀由 Gemini 依命盤與命理知識庫生成，僅供娛樂參考"
      : "解讀內容由 AI 生成，僅供娛樂參考";

  if (view === "chart") renderChart();
  if (view === "reading") renderReading();
  if (view === "luck") renderLuck();
  window.scrollTo(0, 0);
}

// ---------- 第 3 步：上傳 ----------

function showNotice(html, kind = "info") {
  const box = $("#uploadNotice");
  box.hidden = false;
  box.className = `notice${kind === "error" ? " error" : ""}`;
  box.innerHTML = html;
}

function updateSlots() {
  const count = state.files.filter(Boolean).length;
  $("#count").textContent = count;
  $("#countBar").style.width = `${(count / 3) * 100}%`;
  const btn = $("#startBtn");
  btn.disabled = count !== 3;
  btn.innerHTML = count === 3 ? "開始解讀 <span aria-hidden=\"true\">→</span>" : "附上三張後即可查看";
}

$$(".slot").forEach((slot) => {
  const i = Number(slot.dataset.slot);
  const input = $("input", slot);
  const idle = $(".status", slot).textContent;
  input.addEventListener("change", () => {
    const picked = [...input.files];
    let text = idle;
    if (i === 2) {
      // 大運流年：可一次選多張分段截圖
      const pieces = picked.slice(0, MAX_PIECES);
      state.files[i] = pieces.length ? pieces : null;
      if (pieces.length === 1) text = `✓ ${pieces[0].name}・已附上`;
      if (pieces.length > 1) text = `✓ 已附上 ${pieces.length} 段截圖，會自動拼成一張`;
      if (picked.length > MAX_PIECES) text += `（最多 ${MAX_PIECES} 張，已取前 ${MAX_PIECES} 張）`;
    } else {
      state.files[i] = picked[0] || null;
      if (picked[0]) text = `✓ ${picked[0].name}・已附上`;
    }
    slot.classList.toggle("on", Boolean(state.files[i]));
    $(".status", slot).textContent = text;
    updateSlots();
  });
});

$("#startBtn").addEventListener("click", async () => {
  const btn = $("#startBtn");
  btn.disabled = true;
  btn.textContent = "讀取中…";
  showNotice('<span><span class="loading-dot"></span>讀取中…</span>');

  try {
    const images = await prepareImages(state.files);
    const [{ ok, data }] = await Promise.all([post("/extract", { images }), kbReady]);

    if (!ok) {
      showNotice(`<b>讀取失敗</b><span>${esc(data.error || "請稍後再試")}</span>`, "error");
      return;
    }
    const problems = validateChart(state.kb, data);
    if (problems.length) {
      showNotice(
        `<b>有幾個地方 AI 可能讀錯了</b>
         <span>請確認截圖都放在對應的格子、而且畫面完整清楚，再重新上傳。</span>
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
    save();
    $("#uploadNotice").hidden = true;
    startInterpret();
    startDayun();
    location.hash = "#chart";
  } catch (err) {
    showNotice(`<b>連線失敗</b><span>${esc(err.message)}，請確認網路後再試一次。</span>`, "error");
  } finally {
    updateSlots();
  }
});

// ---------- 背景解讀 ----------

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

function paintProgress() {
  $$("[data-progress]").forEach((el) => {
    const v = progressValue(el.dataset.progress);
    $(".n", el).textContent = v;
    $(".fill", el).style.width = `${v}%`;
    el.setAttribute("aria-valuenow", v);
  });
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
    const { ok, data } = await post("/interpret", { chart: state.chart, analysis: state.analysis });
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
}

// 目前以外的大運，和主要解讀同時在背景產生
async function startDayun() {
  if (!state.chart || state.dayunStatus === "loading") return;
  state.dayunStatus = "loading";
  startProgress("dayun");
  rerenderResults();
  try {
    const { ok, data } = await post("/dayun", { chart: state.chart, analysis: state.analysis });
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
}

function rerenderResults() {
  const view = (location.hash || "").slice(1);
  if (view === "reading") renderReading();
  if (view === "luck") renderLuck();
}

// key：這塊內容由哪個請求產生（interpret 或 dayun），進度條各自計算
function readingPlaceholder(key = "interpret") {
  if (key === "interpret" && state.readingStatus === "error") {
    return `<div class="notice error"><b>解讀暫時失敗</b><span>${esc(state.readingError)}</span>
      <div><button class="btn-line" type="button" data-retry>重新產生解讀</button></div></div>`;
  }
  const v = progressValue(key);
  return `<div class="progress" data-progress="${key}" role="progressbar" aria-label="解讀進度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${v}">
    <span class="pct"><span class="n">${v}</span><small>%</small></span>
    <div class="track"><div class="fill" style="width: ${v}%"></div></div>
    <span class="msg"><span class="loading-dot"></span>解讀中…</span>
  </div>`;
}

document.addEventListener("click", (e) => {
  if (e.target.closest("[data-retry]")) startInterpret();
  if (e.target.closest("[data-retry-dayun]")) startDayun();
});

// ---------- 4.1 命盤 ----------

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
  return `<button type="button" class="term${big ? " big" : ""}" data-term="${esc(term)}" aria-pressed="${on}">${esc(label)}</button>`;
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
        <span class="kicker">Step four — Your chart</span>
        <h1 class="h1">你的命盤<span class="dot">。</span></h1>
        <p class="lede">這是 AI 從截圖讀出的四柱。帶虛線的字都能點，旁邊會換成該術語的白話說明。</p>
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
  renderChart();
  const aside = $(".glossary");
  if (aside && window.innerWidth < 900) aside.scrollIntoView({ behavior: "smooth", block: "start" });
});

// ---------- 4.2 三大主題 ----------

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
      <span style="display: flex; flex-wrap: wrap; align-items: baseline; gap: 16px"><span class="kicker">Step four — The reading</span><span class="label gold" style="letter-spacing: .2em">${esc(chart.basic.day_master)}日主・${esc(chart.basic.ming_ge)}・${esc(a.strength)}</span></span>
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
          <span>旺我${a.wangwo.map((w) => `<span class="on">${w}</span>`).join("")}</span>
          <span>剋我${a.kewo.map((w) => `<span class="off">${w}</span>`).join("")}</span>
        </div>
        <span class="foot">AI 生成・僅供娛樂參考</span>
      </div>
      <div class="share-text">
        <span style="display: flex; align-items: baseline; gap: 10px"><span class="label gold">分享</span><span class="en">Share your issue</span></span>
        <h2>把你的這一期<br>傳給朋友<span class="dot">。</span></h2>
        <p class="lede" style="font-size: 16px; max-width: 460px">命盤重點、三大主題，以及「旺我」與「剋我」的五行屬性，整理成一張小封面。和朋友對照彼此的日主屬性，看看誰是你的貴人。</p>
        <button class="btn-dark" type="button" disabled style="align-self: flex-start">下載分享圖（製作中）</button>
      </div>
    </div>`;
}

// ---------- 4.3 大運流年 ----------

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
      <span class="kicker">Step four — Decades &amp; years</span>
      <h1 class="h1">人生的十年一步<span class="dot">。</span></h1>
      <p class="lede">大運每十年換一步，流年則是每一年的變化。點任一步大運看說明，金色標記是你目前所在的位置。</p>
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
        <span style="display: flex; align-items: baseline; gap: 10px"><span class="label">這步大運的流年</span><span class="en">${sel ? `${sel.start_year}–${sel.end_year}` : ""}</span></span>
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

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-dayun]");
  if (!btn) return;
  state.dayunIndex = Number(btn.dataset.dayun);
  renderLuck();
});

// ---------- 啟動 ----------

restore();
updateSlots();
window.addEventListener("hashchange", route);
route();
kbReady.then(() => {
  const view = (location.hash || "").slice(1);
  if (["chart", "reading", "luck"].includes(view)) route();
  if (state.chart && !state.reading) startInterpret();
  if (state.chart && !state.dayunTexts) startDayun();
});
