import type { Rect } from '@walksim/shared';

// 개인정보 가림은 반드시 픽셀 자체에 구워 넣는다(PRD §7.2). 반투명 덮개는 쓰지 않는다.
//  - 검은 상자: 불투명 단색으로 덮어쓴다(가장 안전).
//  - 흐림: 큰 칸으로 평균을 내 정보를 없앤 뒤(모자이크) 부드럽게 번지게 한다. 원래 글자는 되살릴 수 없다.
//    가벼운 흐림(가우시안만)은 되돌릴 수 있으므로 쓰지 않는다.
export const MASK_COLOR = '#111827';

/** 가림 하나: [x, y, w, h](검은 상자) 또는 [x, y, w, h, 'blur'](흐림). 좌표는 이미지 기준 0~1. */
export type Mask = Rect | [number, number, number, number, 'blur'];
export const isBlur = (m: Mask): boolean => m.length === 5 && m[4] === 'blur';
export const maskRect = (m: Mask): Rect => [m[0], m[1], m[2], m[3]];
export const blurMask = (r: Rect): Mask => [r[0], r[1], r[2], r[3], 'blur'];
const MAX_WIDTH = 1600;
const WEBP_QUALITY = 0.82;

export interface EncodedImage {
  blob: Blob;
  width: number;
  height: number;
  hash: string; // SHA-256 hex (내용 기반 파일명·중복 제거용)
}

export async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise(resolve => canvas.toBlob(resolve, type, quality));
}

// 마스크를 픽셀에 굽고 WebP로 인코딩한다. WebP를 지원하지 않으면 PNG(무손실)로 대체한다.
export async function burnMasks(source: Blob, masks: Mask[]): Promise<EncodedImage> {
  const bitmap = await createImageBitmap(source);
  try {
    const scale = Math.min(1, MAX_WIDTH / bitmap.width);
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas 2D 컨텍스트를 만들 수 없습니다.');
    ctx.drawImage(bitmap, 0, 0, width, height);

    // 경계의 안티앨리어싱으로 글자 가장자리가 남지 않도록 바깥쪽으로 1px 여유를 둔다.
    const box = (m: Mask) => {
      const [x, y, w, h] = m;
      const left = Math.max(0, Math.floor(x * width) - 1);
      const top = Math.max(0, Math.floor(y * height) - 1);
      const right = Math.min(width, Math.ceil((x + w) * width) + 1);
      const bottom = Math.min(height, Math.ceil((y + h) * height) + 1);
      return { left, top, w: right - left, h: bottom - top };
    };
    // 흐림을 먼저 굽고, 검은 상자는 그 위에 덮는다(겹치면 검은 상자가 이긴다).
    for (const m of masks.filter(isBlur)) {
      const b = box(m);
      if (b.w > 0 && b.h > 0) pixelateBlur(ctx, b.left, b.top, b.w, b.h);
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = MASK_COLOR;
    for (const m of masks.filter(m => !isBlur(m))) {
      const b = box(m);
      ctx.fillRect(b.left, b.top, b.w, b.h);
    }

    let blob = await canvasToBlob(canvas, 'image/webp', WEBP_QUALITY);
    if (!blob || blob.type !== 'image/webp') blob = await canvasToBlob(canvas, 'image/png');
    if (!blob) throw new Error('이미지 인코딩에 실패했습니다.');

    return { blob, width, height, hash: await sha256Hex(blob) };
  } finally {
    bitmap.close();
  }
}

/**
 * 흐림 가림: 영역을 큰 칸(최소 12px)으로 줄여 평균을 낸 뒤 다시 키우고, 그 위를 한 번 더 번지게 한다.
 * 칸 하나가 글자 한 자보다 크므로 원래 글자 정보는 남지 않는다.
 */
export function pixelateBlur(ctx: CanvasRenderingContext2D, left: number, top: number, w: number, h: number) {
  const cell = Math.max(12, Math.min(40, Math.round(Math.max(w, h) / 12)));
  const cw = Math.max(1, Math.ceil(w / cell));
  const ch = Math.max(1, Math.ceil(h / cell));
  const small = document.createElement('canvas');
  small.width = cw;
  small.height = ch;
  const sctx = small.getContext('2d');
  if (!sctx) return;
  sctx.imageSmoothingEnabled = true;
  sctx.imageSmoothingQuality = 'high';
  // 단계적으로 줄여 칸 안의 모든 픽셀이 평균에 들어가게 한다(한 번에 줄이면 일부 픽셀만 표본으로 쓰일 수 있다).
  let src: CanvasImageSource = ctx.canvas;
  let sx = left, sy = top, sw = w, sh = h;
  while (sw / 2 > cw && sh / 2 > ch) {
    const half = document.createElement('canvas');
    half.width = Math.ceil(sw / 2);
    half.height = Math.ceil(sh / 2);
    const hctx = half.getContext('2d')!;
    hctx.imageSmoothingQuality = 'high';
    hctx.drawImage(src, sx, sy, sw, sh, 0, 0, half.width, half.height);
    src = half; sx = 0; sy = 0; sw = half.width; sh = half.height;
  }
  sctx.drawImage(src, sx, sy, sw, sh, 0, 0, cw, ch);
  ctx.save();
  ctx.beginPath();
  ctx.rect(left, top, w, h);
  ctx.clip();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  // 1) 모자이크로 덮는다(불투명). 2) 같은 그림을 한 번 더 번지게 겹친다 — 번진 가장자리 아래도 이미 모자이크라 원본이 비치지 않는다.
  ctx.drawImage(small, left, top, w, h);
  ctx.filter = `blur(${Math.round(cell / 2)}px)`;
  ctx.drawImage(small, left, top, w, h);
  ctx.restore();
}

export function extensionForMime(mime: string): string {
  return mime === 'image/webp' ? 'webp' : mime === 'image/png' ? 'png' : 'jpg';
}

// Data URL -> Blob. 로컬 디코딩만 수행하며 네트워크 요청은 발생하지 않는다.
export function dataUrlToBlob(dataUrl: string): Blob {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl);
  if (!match) throw new Error('유효하지 않은 Data URL입니다.');
  const [, mime = 'application/octet-stream', isBase64, data] = match;
  if (!isBase64) return new Blob([decodeURIComponent(data)], { type: mime });
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}
