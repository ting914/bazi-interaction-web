// 分享圖：依結果頁的預覽卡片，用 Canvas 畫成 PNG
// 座標以預覽卡片的 CSS 像素為單位（卡片 260 × 420），輸出時放大 SCALE 倍

const SCALE = 4;
const W = 300; // 卡片外留白＋右下陰影
const H = 520;
const CARD = { x: 15, y: 15, w: 260, h: 480, pad: 20 };

const C = {
  paper: "#F3EEE4",
  paperLight: "#FBF8F1",
  paperDark: "#EAE3D5",
  ink: "#1B1915",
  muted: "#6B655B",
  rule: "#CFC6B6",
  accent: "#A8843F",
};
const SERIF = '"Noto Serif TC", serif';
const SANS = '"Noto Sans TC", system-ui, sans-serif';

// Google Fonts 的中文字型依字元分段下載，畫之前要把會用到的字先載入
async function loadFonts(text) {
  if (!document.fonts?.load) return;
  const fonts = [`900 38px ${SERIF}`, `600 13px ${SERIF}`, `900 26px ${SERIF}`, `700 13px ${SERIF}`, `400 13px ${SERIF}`, `400 12px ${SANS}`, `400 10px ${SANS}`];
  await Promise.all(fonts.map((f) => document.fonts.load(f, text).catch(() => {})));
}

// 逐字畫出有字距的文字（ctx.letterSpacing 在部分 Safari 不支援）
function spacedWidth(ctx, text, spacing) {
  return [...text].reduce((w, ch) => w + ctx.measureText(ch).width + spacing, 0) - spacing;
}
function drawSpaced(ctx, text, x, y, spacing) {
  for (const ch of text) {
    ctx.fillText(ch, x, y);
    x += ctx.measureText(ch).width + spacing;
  }
}

// 依寬度以詞為單位換行（詞之間用「・」相接）
function wrapWords(ctx, words, maxWidth) {
  const lines = [];
  let line = "";
  for (const w of words) {
    const next = line ? `${line}・${w}` : w;
    if (line && ctx.measureText(next).width > maxWidth) {
      lines.push(line);
      line = w;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

// 依寬度逐字換行
function wrap(ctx, text, maxWidth) {
  const lines = [];
  let line = "";
  for (const ch of text) {
    if (line && ctx.measureText(line + ch).width > maxWidth) {
      lines.push(line);
      line = ch;
    } else {
      line += ch;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function draw(ctx, d) {
  const { x: cx, y: cy, w: cw, h: ch, pad } = CARD;
  const left = cx + pad;
  const inner = cw - pad * 2;

  // 背景、陰影、卡片
  ctx.fillStyle = C.paper;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = C.ink;
  ctx.fillRect(cx + 10, cy + 10, cw, ch);
  ctx.fillStyle = C.paperLight;
  ctx.fillRect(cx, cy, cw, ch);
  ctx.strokeStyle = C.ink;
  ctx.lineWidth = 1;
  ctx.strokeRect(cx + 0.5, cy + 0.5, cw - 1, ch - 1);

  ctx.textBaseline = "alphabetic";
  let y = cy + pad;

  // 小標
  ctx.font = `400 10px ${SANS}`;
  ctx.fillStyle = C.muted;
  drawSpaced(ctx, "八字 × AI", left, y + 9, 1.6);
  y += 14 + 14;

  // 大標「命盤解讀」置中
  ctx.font = `900 26px ${SERIF}`;
  ctx.fillStyle = C.ink;
  const tw = spacedWidth(ctx, "命盤解讀", 7.8);
  drawSpaced(ctx, "命盤解讀", cx + (cw - tw) / 2, y + 23, 7.8);
  y += 26 + 14;

  // 粗線（與預覽一致）
  ctx.fillRect(left, y, inner, 3);
  y += 3 + 14;

  // 我是什麼樣的人：日主天干的意象＋性格關鍵詞
  const me = d.persona;
  ctx.font = `400 11px ${SANS}`;
  ctx.fillStyle = C.muted;
  drawSpaced(ctx, "我是", left, y + 10, 2.2);
  y += 13;

  // 意象字數多時縮小字級，讓「型的人」放得下（例如「燭火、星光」）
  ctx.font = `900 18px ${SERIF}`;
  const suffixW = ctx.measureText("型的人").width + 4;
  let size = 38;
  ctx.font = `900 ${size}px ${SERIF}`;
  while (size > 20 && ctx.measureText(me.image).width + suffixW > inner) {
    size -= 1;
    ctx.font = `900 ${size}px ${SERIF}`;
  }
  ctx.fillStyle = C.accent;
  ctx.fillText(me.image, left, y + 36);
  const iw = ctx.measureText(me.image).width;
  ctx.font = `900 18px ${SERIF}`;
  ctx.fillStyle = C.ink;
  ctx.fillText("型的人", left + iw + 4, y + 36);
  y += 46 + 6;

  ctx.font = `400 11px ${SANS}`;
  ctx.fillStyle = C.muted;
  drawSpaced(ctx, `${d.dayMaster}日主・${me.yinyang}${me.wuxing}・${d.mingGe}`, left, y + 10, 0.9);
  y += 14 + 14;

  if (me.traits.length) {
    ctx.font = `600 13px ${SERIF}`;
    const tl = wrapWords(ctx, me.traits, inner - 20);
    const bh = tl.length * 20.8 + 16;
    ctx.fillStyle = C.paperDark;
    ctx.fillRect(left, y, inner, bh);
    ctx.fillStyle = C.ink;
    tl.forEach((line, i) => ctx.fillText(line, left + 10, y + 8 + 15 + i * 20.8));
    y += bh + 14;
  }

  // 三大主題關鍵詞
  d.themes.forEach(([label, word]) => {
    ctx.font = `700 13px ${SERIF}`;
    ctx.fillStyle = C.ink;
    const lw = ctx.measureText(label + "　").width;
    ctx.fillText(label, left, y + 14);
    ctx.font = `400 13px ${SERIF}`;
    const lines = wrap(ctx, word, inner - lw);
    lines.forEach((line, i) => {
      ctx.fillText(line, left + lw, y + 14 + i * 19.5);
    });
    y += lines.length * 19.5 + 8;
  });
  y += 6;

  // 旺我／剋我
  ctx.fillStyle = C.rule;
  ctx.fillRect(left, y, inner, 1);
  y += 13;
  const chipRow = (label, list, on) => {
    ctx.font = `400 12px ${SANS}`;
    ctx.fillStyle = C.ink;
    ctx.fillText(label, left, y + 15);
    let x = left + ctx.measureText(label).width + 8;
    ctx.font = `900 13px ${SERIF}`;
    list.forEach((w) => {
      const chw = ctx.measureText(w).width + 20;
      if (on) {
        ctx.fillStyle = C.accent;
        ctx.fillRect(x, y + 1, chw, 21);
        ctx.fillStyle = "#FFFFFF";
      } else {
        ctx.strokeStyle = C.ink;
        ctx.strokeRect(x + 0.5, y + 1.5, chw - 1, 20);
        ctx.fillStyle = C.ink;
      }
      ctx.fillText(w, x + 10, y + 16);
      x += chw + 8;
    });
    y += 23 + 8;
  };
  chipRow("旺我", d.wangwo, true);
  chipRow("剋我", d.kewo, false);

  // 頁尾
  ctx.font = `400 10px ${SANS}`;
  ctx.fillStyle = C.muted;
  drawSpaced(ctx, "AI 生成・僅供娛樂參考", left, cy + ch - pad, 1.2);
}

// d：{ dayMaster, mingGe, themes: [[標題, 關鍵詞]…], wangwo: [], kewo: [] }
export async function makeShareImage(d) {
  const allText = ["八字 × AI 命盤解讀 旺我剋我 我是型的人日主陰陽木火土金水 AI 生成・僅供娛樂參考", d.dayMaster, d.mingGe, d.persona.image, ...d.persona.traits, ...d.themes.flat(), ...d.wangwo, ...d.kewo].join("");
  await loadFonts(allText);
  const canvas = document.createElement("canvas");
  canvas.width = W * SCALE;
  canvas.height = H * SCALE;
  const ctx = canvas.getContext("2d");
  ctx.scale(SCALE, SCALE);
  draw(ctx, d);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("圖片產生失敗"))), "image/png"));
}

// 手機：叫出分享選單（可存到相簿）；電腦或不支援時：直接下載
export async function saveShareImage(blob, filename, preferShare) {
  const file = new File([blob], filename, { type: "image/png" });
  if (preferShare && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: "我的命盤解讀" });
      return;
    } catch (err) {
      if (err.name === "AbortError") return; // 使用者自己取消
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
