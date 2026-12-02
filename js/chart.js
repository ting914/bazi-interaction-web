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
    if (expectHidden.join() !== gotHidden.join()) {
      problems.push(`${p.position}藏干讀到「${gotHidden.join("")}」，${p.branch}應藏「${expectHidden.join("")}」`);
    } else {
      p.hidden.forEach((h) => {
        const expect = computeShishen(kb, dm, h.stem);
        if (expect !== h.shishen) problems.push(`${p.position}藏干 ${h.stem} 十神讀到「${h.shishen}」，應為「${expect}」`);
      });
    }
  }

  (chart.dayun || []).forEach((d, i) => {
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
