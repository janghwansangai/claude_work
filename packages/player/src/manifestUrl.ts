// 매니페스트 위치 결정 (서버 요청 없이 정적 파일만 사용)
//  - ?lesson=<id>          → play/<id>/manifest.json
//  - /play/<id>/ 경로의 페이지 → 같은 폴더의 manifest.json (PRD §9.1 배포 구조)
//  - 그 외(개발 서버)        → play/sample-drive/manifest.json
export function resolveManifestUrl(location: Location = window.location): URL {
  const base = new URL(import.meta.env.BASE_URL, location.href);
  const lesson = new URLSearchParams(location.search).get('lesson');
  if (lesson && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(lesson)) return new URL(`play/${lesson}/manifest.json`, base);
  if (/\/play\/[^/]+\/(index\.html)?$/.test(location.pathname)) return new URL('manifest.json', location.href);
  return new URL('play/sample-drive/manifest.json', base);
}

// 자산 경로는 매니페스트 기준 상대 경로이며, 다른 출처(외부 URL)로 벗어나면 사용하지 않는다.
export function resolveAssetUrl(path: string | undefined, manifestUrl: URL): string {
  if (!path) return '';
  const url = new URL(path, manifestUrl);
  return url.origin === manifestUrl.origin ? url.href : '';
}

// 한 파일(HTML)로 내보낸 실습: 매니페스트와 이미지(data: URL)가 페이지 안 <script type="application/json" id="walksim-lesson">에 들어 있다.
// 더블클릭(file://)으로 열어도 네트워크 요청 없이 동작한다.
export interface EmbeddedLesson { manifest: unknown; files: Record<string, string> }
export function readEmbeddedLesson(doc: Document = document): EmbeddedLesson | null {
  const el = doc.getElementById('walksim-lesson');
  if (!el || el.getAttribute('type') !== 'application/json') return null;
  const data = JSON.parse(el.textContent ?? '');
  if (!data || typeof data !== 'object' || !data.manifest || typeof data.files !== 'object') throw new Error('실습 파일 형식이 올바르지 않습니다.');
  return data as EmbeddedLesson;
}
/** 들어 있는 이미지(data:image/…)만 쓴다. 다른 주소로 벗어나는 경로는 쓰지 않는다. */
export function embeddedAssetUrl(path: string | undefined, files: Record<string, string>): string {
  if (!path) return '';
  const v = Object.prototype.hasOwnProperty.call(files, path) ? files[path] : '';
  return typeof v === 'string' && /^data:image\/(webp|png|jpeg|gif);base64,/.test(v) ? v : '';
}
