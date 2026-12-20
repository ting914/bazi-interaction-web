// 截圖上傳前的處理：轉成 base64，並把分段截圖拼成一張長圖
//
// 算命網 2026/12 改版後，命格與身強身弱移到最上方的深色總覽卡，和「基本資訊」一張截不完，
// 第一格可以傳 1 到 2 張；手機畫面放不下大運，第三格可以傳 1 到 4 張。
// 這裡把多張由上到下拼成一張，中間留灰色間隔，Worker 仍然只收到三張圖，
// 因此不用修改或重新部署 Worker；擷取 prompt 會告訴 Gemini 第一、三張可能是分段拼接的。

export const MAX_PIECES = 4;
const MAX_WIDTH = 2400; // 拼接後的寬度上限，保留表格文字的清晰度
const GAP = 32; // 段落之間的灰色間隔（像素）

export function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function loadImage(file) {
  if (window.createImageBitmap) return createImageBitmap(file);
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// 多張截圖由上到下拼成一張 JPEG；只有一張時原樣送出
export async function stitchImages(files) {
  if (files.length === 1) return { mimeType: files[0].type, data: await toBase64(files[0]) };

  const images = await Promise.all(files.map(loadImage));
  const width = Math.min(MAX_WIDTH, Math.max(...images.map((im) => im.width)));
  const sized = images.map((im) => {
    const scale = Math.min(1, width / im.width);
    return { im, w: Math.round(im.width * scale), h: Math.round(im.height * scale) };
  });
  const height = sized.reduce((sum, s) => sum + s.h, 0) + GAP * (sized.length - 1);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#9E9E9E";
  ctx.fillRect(0, 0, width, height);
  let y = 0;
  for (const s of sized) {
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, y, width, s.h);
    ctx.drawImage(s.im, 0, y, s.w, s.h);
    y += s.h + GAP;
  }
  images.forEach((im) => im.close?.());
  return { mimeType: "image/jpeg", data: canvas.toDataURL("image/jpeg", 0.92).split(",")[1] };
}

// slots：[基本資訊 File[]（總覽卡＋基本資訊，1 到 2 張）, 八字四柱 File, 大運流年 File[]]
const byTime = (files) => [...files].sort((a, b) => a.lastModified - b.lastModified);
export async function prepareImages(slots) {
  const [basicFiles, pillars, dayunFiles] = slots;
  return Promise.all([
    stitchImages(byTime(basicFiles)),
    toBase64(pillars).then((data) => ({ mimeType: pillars.type, data })),
    stitchImages(byTime(dayunFiles)),
  ]);
}
