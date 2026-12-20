// 命盤規則計算：十神推算、流年推算、擷取結果檢查
// 全部以 data/bazi_knowledge.json 為依據，不依賴 AI。

const STEMS = "甲乙丙丁戊己庚辛壬癸";
const BRANCHES = "子丑寅卯辰巳午未申酉戌亥";

// 以日主為基準，推算另一個天干的十神
export function computeShishen(kb, dayStem, otherStem) {
  const a = kb.tiangan[dayStem];
  const b = kb.tiangan[otherStem];
  if (!a || !b) return null;
  const { sheng, ke } = kb.wuxing.relations;
  let rel;
  if (a.wuxing === b.wuxing) rel = "同我";
  else if (sheng[a.wuxing] === b.wuxing) rel = "我生";
  else if (ke[a.wuxing] === b.wuxing) rel = "我剋";
  else if (ke[b.wuxing] === a.wuxing) rel = "剋我";
  else rel = "生我";
  return kb.shishen.rules[rel][a.yinyang === b.yinyang ? "同陰陽" : "異陰陽"];
}

// 由西元年份推算流年干支（干支 60 年一輪，西元 4 年為甲子）
export function ganzhiOfYear(year) {
  const i = (((year - 4) % 60) + 60) % 60;
  return STEMS[i % 10] + BRANCHES[i % 12];
}

// 干支合法性：天干與地支陰陽要相同
function isValidPair(kb, stem, branch) {
  const s = kb.tiangan[stem];
  const b = kb.dizhi[branch];
  return Boolean(s && b && s.yinyang === b.yinyang);
}

// 檢查 Gemini 的擷取結果。回傳問題清單，空陣列代表全部通過。
export function validateChart(kb, chart) {
  const problems = [];
  if (!chart || chart.is_valid_chart !== true) {
    problems.push(`截圖格式不符：${chart?.invalid_reason || "未說明原因"}`);
    return problems;
  }

  const day = chart.pillars?.find((p) => p.position === "日柱");
  if (!day) return ["找不到日柱"];
  const dm = day.stem;

  if (!chart.basic?.ming_ge || !/[強弱]/.test(chart.basic?.strength || "")) {
    problems.push("沒有讀到命格或身強身弱：第一張請從深色總覽卡（「坤造／乾造 … 出生」）開始截，一張截不完可以分兩張一起上傳");
  }
  if (!chart.basic?.day_master?.startsWith(dm)) {
    problems.push(`日主「${chart.basic?.day_master}」與日柱天干「${dm}」不一致`);
  }

  for (const p of chart.pillars) {
    if (!isValidPair(kb, p.stem, p.branch)) {
      problems.push(`${p.position}「${p.stem}${p.branch}」不是合法干支`);
      continue;
    }
    if (p.position !== "日柱") {
      const expect = computeShishen(kb, dm, p.stem);
      if (expect !== p.stem_shishen) problems.push(`${p.position}天干十神讀到「${p.stem_shishen}」，應為「${expect}」`);
    }
    const expectHidden = kb.dizhi[p.branch].canggan;
    const gotHidden = (p.hidden || []).map((h) => h.stem);
    // 藏干的排列順序各家版本不同（例如巳有「丙戊庚」與「丙庚戊」），只比對藏了哪些天干
    const sameSet = (x, y) => x.length === y.length && [...x].sort().join() === [...y].sort().join();
    if (!sameSet(expectHidden, gotHidden)) {
      problems.push(`${p.position}藏干讀到「${gotHidden.join("")}」，${p.branch}應藏「${expectHidden.join("")}」`);
    } else {
      p.hidden.forEach((h) => {
        const expect = computeShishen(kb, dm, h.stem);
        if (expect !== h.shishen) problems.push(`${p.position}藏干 ${h.stem} 十神讀到「${h.shishen}」，應為「${expect}」`);
      });
    }
  }

  // 手機分段截圖時，相鄰兩段可能重疊而讀到同一步大運：依起始年份去重並排序
  const seen = new Set();
  chart.dayun = (chart.dayun || [])
    .filter((d) => !seen.has(d.start_year) && seen.add(d.start_year))
    .sort((x, y) => x.start_year - y.start_year);
  if (chart.dayun.length < 9) {
    problems.push(`大運只讀到 ${chart.dayun.length} 步，應有 9 步；請確認大運表從左到右都有截到`);
  }

  chart.dayun.forEach((d, i) => {
    const label = `第 ${i + 1} 步大運「${d.stem}${d.branch}」`;
    if (!isValidPair(kb, d.stem, d.branch)) {
      problems.push(`${label}不是合法干支`);
      return;
    }
    const expect = computeShishen(kb, dm, d.stem);
    if (expect !== d.shishen) problems.push(`${label}十神讀到「${d.shishen}」，應為「${expect}」`);
    if (d.end_year - d.start_year !== 9) problems.push(`${label}起止年份 ${d.start_year}-${d.end_year} 不是十年`);
    const prev = chart.dayun[i - 1];
    if (prev && d.start_year !== prev.end_year + 1) problems.push(`${label}起始年份沒有接續上一步`);
  });

  return problems;
}

// ---------- 命盤分析：交給 AI 解讀前，先由程式算好的結果 ----------

const POSITION_LABEL = { 年柱: "年支", 月柱: "月支", 日柱: "日支", 時柱: "時支" };

// 找出兩組地支之間的合、半合、沖、刑。a、b 為 [{label, branch}]；同一組內比對時 b 傳 null
function findRelations(kb, a, b) {
  const rel = kb.dizhi_relations;
  const found = [];
  const pairs = [];
  if (b) {
    a.forEach((x) => b.forEach((y) => pairs.push([x, y])));
  } else {
    a.forEach((x, i) => a.slice(i + 1).forEach((y) => pairs.push([x, y])));
  }
  const same = (p, x, y) => (p[0] === x && p[1] === y) || (p[0] === y && p[1] === x);

  for (const [x, y] of pairs) {
    const between = `${x.label}${x.branch} × ${y.label}${y.branch}`;
    if (rel.liuhe.some((p) => same(p, x.branch, y.branch))) {
      found.push({ type: "合", name: `${x.branch}${y.branch}合`, between });
    }
    const half = rel.banhe.pairs.find((p) => same(p.pair, x.branch, y.branch));
    if (half) found.push({ type: "半合", name: `${x.branch}${y.branch}半合，帶有${half.tendency}的傾向`, between });
    if (rel.liuchong.some((p) => same(p, x.branch, y.branch))) {
      found.push({ type: "沖", name: `${x.branch}${y.branch}沖`, between });
    }
    for (const [kind, group] of Object.entries(rel.xing)) {
      if (kind === "note") continue;
      const isSelf = kind === "自刑";
      if (isSelf ? x.branch === y.branch && group.includes(x.branch)
                 : x.branch !== y.branch && group.includes(x.branch) && group.includes(y.branch)) {
        found.push({ type: "刑", name: isSelf ? `${x.branch}${y.branch}自刑` : `${x.branch}${y.branch}${kind}`, between });
      }
    }
  }
  return found;
}

// 以日主看某個五行屬於生我、同我、我生、我剋、剋我哪一種
function relationOf(kb, dayWx, wx) {
  const { sheng, ke } = kb.wuxing.relations;
  if (wx === dayWx) return "同我";
  if (sheng[wx] === dayWx) return "生我";
  if (sheng[dayWx] === wx) return "我生";
  if (ke[dayWx] === wx) return "我剋";
  return "剋我";
}

export function analyzeChart(kb, chart, year = new Date().getFullYear()) {
  const day = chart.pillars.find((p) => p.position === "日柱");
  const dm = day.stem;
  const dayWx = kb.tiangan[dm].wuxing;

  // 五行分布：四柱天干加地支本身的五行，共 8 個字
  const wuxingCount = { 木: 0, 火: 0, 土: 0, 金: 0, 水: 0 };
  chart.pillars.forEach((p) => {
    wuxingCount[kb.tiangan[p.stem].wuxing] += 1;
    wuxingCount[kb.dizhi[p.branch].wuxing] += 1;
  });
  const excess = Object.keys(wuxingCount).filter((k) => wuxingCount[k] >= 3);
  const lack = Object.keys(wuxingCount).filter((k) => wuxingCount[k] === 0);

  // 十神分布：日主以外的天干，加上全部藏干
  const shishenCount = {};
  const shishenPositions = {};
  const add = (s, where) => {
    shishenCount[s] = (shishenCount[s] || 0) + 1;
    (shishenPositions[s] ||= []).push(where);
  };
  chart.pillars.forEach((p) => {
    if (p.position !== "日柱") add(computeShishen(kb, dm, p.stem), `${p.position}天干${p.stem}`);
    kb.dizhi[p.branch].canggan.forEach((h) => add(computeShishen(kb, dm, h), `${p.position}藏干${h}`));
  });

  // 旺我、剋我，以及依身強弱判斷有利與否
  const elements = Object.keys(wuxingCount);
  const wangwo = elements.filter((wx) => ["生我", "同我"].includes(relationOf(kb, dayWx, wx)));
  const kewo = elements.filter((wx) => relationOf(kb, dayWx, wx) === "剋我");
  const strength = chart.basic.strength.includes("弱") ? "身弱" : chart.basic.strength.includes("強") ? "身強" : chart.basic.strength;
  const favorable = strength === "身弱" ? wangwo : strength === "身強" ? elements.filter((wx) => !wangwo.includes(wx)) : [];

  // 目前大運與今年流年
  const dayun = chart.dayun.find((d) => year >= d.start_year && year <= d.end_year) || null;
  const lnGz = ganzhiOfYear(year);
  const liunian = { year, stem: lnGz[0], branch: lnGz[1], shishen: computeShishen(kb, dm, lnGz[0]) };
  const suiyunBinglin = Boolean(dayun && dayun.stem === liunian.stem && dayun.branch === liunian.branch);

  // 地支關係
  const natal = chart.pillars.map((p) => ({ label: POSITION_LABEL[p.position], branch: p.branch }));
  const relations = {
    natal: findRelations(kb, natal, null),
    dayun: dayun ? findRelations(kb, [{ label: "大運", branch: dayun.branch }], natal) : [],
    liunian: [
      ...findRelations(kb, [{ label: "流年", branch: liunian.branch }], natal),
      ...(dayun ? findRelations(kb, [{ label: "流年", branch: liunian.branch }], [{ label: "大運", branch: dayun.branch }]) : []),
    ],
  };


  // 大運、流年的五行對日主是幫助還是消耗，依身強弱判斷有利與否
  const wuxingNote = (stem, branch) => {
    const parts = [...new Set([kb.tiangan[stem].wuxing, kb.dizhi[branch].wuxing])].map((wx) => {
      const r = relationOf(kb, dayWx, wx);
      const good = favorable.includes(wx);
      return { wuxing: wx, relation: r, favorable: good };
    });
    return parts;
  };

  const dayunSteps = chart.dayun.map((d) => ({
    ...d,
    is_current: d === dayun,
    branch_shishen: computeShishen(kb, dm, kb.dizhi[d.branch].canggan[0]),
    period_text: `${d.start_year} 到 ${d.end_year} 年（約 ${d.start_age} 到 ${d.start_age + 9} 歲）`,
    ...(({ headline, text, stage }) => ({ headline, summary: text, life_stage: stage }))(describeDayun(kb, dm, d)),
    wuxing: wuxingNote(d.stem, d.branch),
    relations: findRelations(kb, [{ label: "大運", branch: d.branch }], natal),
  }));

  return {
    day_master: { stem: dm, wuxing: dayWx, yinyang: kb.tiangan[dm].yinyang },
    strength,
    ming_ge: chart.basic.ming_ge,
    wuxing_count: wuxingCount,
    wuxing_excess: excess,
    wuxing_lack: lack,
    shishen_count: shishenCount,
    shishen_positions: shishenPositions,
    wangwo,
    kewo,
    favorable,
    current_dayun: dayun
      ? {
          ...dayun,
          branch_shishen: computeShishen(kb, dm, kb.dizhi[dayun.branch].canggan[0]),
          // 給 AI 照抄、也給網頁顯示的期間文字，避免 AI 自己算錯年份
          period_text: `${dayun.start_year} 到 ${dayun.end_year} 年（約 ${dayun.start_age} 到 ${dayun.start_age + 9} 歲）`,
          wuxing: wuxingNote(dayun.stem, dayun.branch),
          life_stage: lifeStage(kb, dayun.start_age).label,
        }
      : null,
    liunian: {
      ...liunian,
      branch_shishen: computeShishen(kb, dm, kb.dizhi[liunian.branch].canggan[0]),
      period_text: `${year} 年`,
      wuxing: wuxingNote(liunian.stem, liunian.branch),
    },
    dayun_steps: dayunSteps,
    suiyun_binglin: suiyunBinglin,
    relations,
  };
}

// 依大運起始年齡判斷人生階段（取這十年的中間年齡）
export function lifeStage(kb, startAge) {
  const mid = startAge + 5;
  return kb.dayun_guide.stages.find((s) => mid <= s.max_age) || kb.dayun_guide.stages.at(-1);
}

// 每一步大運的標題與說明：不經 AI，依十神與人生階段從知識庫組成，點開時立即顯示
export function describeDayun(kb, dayStem, step) {
  const stemSS = computeShishen(kb, dayStem, step.stem);
  const g = kb.dayun_guide.shishen[stemSS];
  const stage = lifeStage(kb, step.start_age);
  if (!g) return { headline: "", text: "", stage: stage.label };
  const [a, b] = stage.focus.map((k) => g[k]);
  return { headline: g.headline, text: `${stage.intro}${a}；${b}。`, stage: stage.label };
}

// 術語表「在你的命盤裡」的說明文字，由程式依命盤產生
export function termInChart(kb, chart, analysis, term) {
  const dm = analysis.day_master;
  if (term === "日主") return `你的日主是${dm.stem}${dm.wuxing}（${dm.yinyang}${dm.wuxing}），整張命盤都以它為基準。`;
  if (term === "命格") return `你的命格是${analysis.ming_ge}。`;
  if (term === "身強／身弱" || term === "身強" || term === "身弱") {
    const fav = analysis.favorable.length ? `，對你比較有利的五行是${analysis.favorable.join("、")}` : "";
    return `你的命盤判定為${analysis.strength}${fav}。`;
  }
  const where = analysis.shishen_positions[term];
  if (where) return `你的命盤裡共有 ${where.length} 個${term}，出現在${where.join("、")}。`;
  if (kb.shishen.meanings[term]) return `你的四柱裡沒有${term}，但它可能出現在大運或流年。`;
  return "";
}
