// WalkSim 데스크톱: 윈도우·맥의 모든 프로그램(윈도우 자체, 브라우저 화면, 유니티 등)을 녹화하는 앱.
// 교사용 에디터(웹과 동일)를 앱 안에서 열고, 전역 입력 훅 + 화면 스트림으로 "동작 직전 화면"과 동작 종류를 기록한다.
// 개인정보: 원본 화면은 메모리에서만 다루고 에디터 검수함으로만 전달한다. 디스크·네트워크로 보내지 않는다.
import {
  app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, net, protocol, safeStorage, screen, session, shell, systemPreferences,
  WebContentsView, type Display, type MenuItemConstructorOptions,
} from 'electron';
import { APP_AUTHOR, APP_NAME, bugReportUrl } from '@walksim/shared/feedback';
import { autoUpdateEnabled, checkForUpdates, initUpdates, onIdle as updatesOnIdle, setAutoUpdateEnabled, supported as updatesSupported } from './updater';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ActionClassifier, type DesktopAction, type InputEvent, type Point } from './recorder/actions';
import { inRect, normalizeInRegion, pickElementRect, type RectDip } from './recorder/geometry';
import { createKeyMapper } from './recorder/keymap';
import { safeLabel } from './recorder/privacy';
import { UiAutomation, type ElementInfo } from './recorder/uia';

const APP_DIR = path.join(__dirname, 'app');
const UI_DIR = path.join(__dirname, 'ui');
const EDITOR_URL = 'walksim://app/editor/index.html';

// 테스트·여러 교사 프로필용: 데이터 폴더를 따로 지정할 수 있다.
// 표시 이름(productName)은 ‘실습 녹화기’지만 데이터 폴더·키체인 항목은 package.json의 name(@walksim/desktop)을 따르므로
// 이름을 바꿔도 저장된 프로젝트와 검수 전 캡처가 그대로 남는다.
if (process.env.WALKSIM_USER_DATA) app.setPath('userData', process.env.WALKSIM_USER_DATA);

protocol.registerSchemesAsPrivileged([
  { scheme: 'walksim', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

let editorWin: BrowserWindow | null = null;
let editorReady = false;
const queue: unknown[] = [];

interface Recording {
  display: Display;
  region: RectDip;
  classifier: ActionClassifier;
  paused: boolean;
  count: number;
  capture: BrowserWindow;
  toolbar: BrowserWindow;
  frames: Map<number, Promise<string | null>>;   // 이벤트 번호 → 고정해 둔 직전 화면(JPEG data URL)
  elements: Map<number, Promise<ElementInfo | null>>;
  chain: Promise<void>;
  nextId: number;
}
let rec: Recording | null = null;
// 화면 스트림(getUserMedia) 권한을 줄 창. 캡처 창 하나뿐이다.
const mediaAllowed = new Set<number>();

const uia = new UiAutomation();

// ---------- 앱 파일 제공 (walksim://app/...) ----------
function serveApp() {
  protocol.handle('walksim', req => {
    const url = new URL(req.url);
    const rel = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
    const file = path.join(APP_DIR, rel);
    if (url.host !== 'app' || !file.startsWith(APP_DIR + path.sep) || !fs.existsSync(file)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

// 에디터·보조 창이 외부 사이트로 이동하거나 새 창을 여는 것을 막는다.
function lockDown(win: BrowserWindow, allowedPrefix: string) {
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(allowedPrefix)) e.preventDefault(); });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url); // 도움말 링크 등은 기본 브라우저로
    return { action: 'deny' };
  });
}

function createEditor() {
  editorWin = new BrowserWindow({
    width: 1400,
    height: 900,
    title: '실습 녹화기',
    webPreferences: { preload: path.join(__dirname, 'preload-editor.js'), contextIsolation: true, sandbox: true },
  });
  lockDown(editorWin, 'walksim://app/');
  editorWin.on('closed', () => { editorWin = null; editorReady = false; });
  void editorWin.loadURL(EDITOR_URL);
}

function sendToEditor(channel: string, payload: unknown) {
  editorWin?.webContents.send(channel, payload);
}

function deliver(payload: unknown) {
  if (editorWin && editorReady) sendToEditor('rec:capture', payload);
  else queue.push(payload);
}

function broadcastState() {
  const state = rec ? { recording: true, paused: rec.paused, count: rec.count } : { recording: false, paused: false, count: 0 };
  sendToEditor('rec:state', state);
  rec?.toolbar.webContents.send('toolbar:state', state);
}

// ---------- 권한 (macOS) ----------
const BUNDLE_ID = 'app.walksim.desktop'; // package.json build.appId 와 같아야 한다
const TCC_SERVICES = ['ScreenCapture', 'Accessibility', 'ListenEvent'];

// 서명 없는(애드혹) 앱은 새 버전을 설치할 때마다 서명값이 바뀌어, 설정에는 켜져 있어도 예전 버전에 준 권한으로 남는다.
// 이때는 WalkSim의 권한 기록을 지우고 다시 허용받아야 한다.
async function resetPermissionsAndRelaunch() {
  const { execFile } = await import('node:child_process');
  await Promise.all(TCC_SERVICES.map(service => new Promise<void>(resolve => {
    execFile('/usr/bin/tccutil', ['reset', service, BUNDLE_ID], () => resolve());
  })));
  await dialog.showMessageBox({
    type: 'info',
    message: '실습 녹화기의 예전 권한 기록을 지웠습니다',
    detail: '앱이 다시 시작됩니다. 다시 ‘화면 녹화 시작’을 누르고, macOS가 묻는 화면 기록·손쉬운 사용 권한을 허용하세요.\n권한을 허용한 뒤 macOS가 “종료 후 다시 열기”를 요구하면 실습 녹화기를 한 번 더 다시 실행하면 됩니다.',
  });
  app.relaunch();
  app.exit(0);
}

// macOS는 앱이 실제로 화면을 찍으려고 시도해야 권한 목록에 앱을 올리고 허용 요청을 띄운다.
// (1x1 같은 빈 요청은 실제 캡처가 일어나지 않아 목록에 나타나지 않을 수 있다)
async function probeScreenCapture() {
  await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 320, height: 200 } }).catch(() => []);
}

// DMG 창에서 바로 실행하면 macOS가 매번 임시 위치(App Translocation)에서 실행해 권한이 유지되지 않는다.
async function offerMoveToApplications() {
  if (process.platform !== 'darwin' || !app.isPackaged || app.isInApplicationsFolder()) return;
  const { response } = await dialog.showMessageBox({
    type: 'question',
    buttons: ['응용 프로그램 폴더로 옮기기 (권장)', '나중에'],
    defaultId: 0,
    cancelId: 1,
    message: '실습 녹화기를 응용 프로그램 폴더로 옮길까요?',
    detail: '다운로드 폴더나 설치 디스크(DMG) 창에서 바로 실행하면 macOS가 화면 기록 권한을 기억하지 못합니다. 옮긴 뒤 자동으로 다시 시작합니다.',
  });
  if (response !== 0) return;
  try {
    app.moveToApplicationsFolder();
  } catch (err) {
    await dialog.showMessageBox({ type: 'warning', message: '옮기지 못했습니다', detail: `Finder에서 실습 녹화기를 응용 프로그램 폴더로 끌어다 놓은 뒤 그곳에서 실행하세요.\n(${(err as Error).message})` });
  }
}

type PermissionChoice = 'ok' | 'reset';

// macOS가 직접 띄우는 권한 요청 창(‘시스템 설정 열기’)이 새로 설치한 앱을 정확히 가리키므로 그 창을 쓰도록 안내한다.
// (우리 쪽 ‘설정 열기’로 가면 새 앱이 목록에 없을 수 있어 혼란스러우므로 두지 않는다)
async function askAboutPermission(kind: 'screen' | 'input'): Promise<PermissionChoice> {
  const where = kind === 'screen' ? '화면 및 시스템 오디오 녹음' : '손쉬운 사용';
  const { response } = await dialog.showMessageBox({
    type: 'info',
    buttons: ['확인', '권한 다시 설정'],
    defaultId: 0,
    cancelId: 0,
    message: kind === 'screen' ? '화면 기록 권한이 필요합니다' : '손쉬운 사용 권한이 필요합니다',
    detail: [
      `macOS가 띄운 안내 창에서 ‘시스템 설정 열기’를 누르고, ${where} 목록에서 실습 녹화기를 켜 주세요.`,
      '그다음 실습 녹화기를 종료(⌘Q)했다가 다시 실행하면 녹화할 수 있습니다.',
      ...(kind === 'input' ? ['', '클릭·키 입력의 “종류”만 기록하며, 입력한 글자 내용은 기록하지 않습니다.'] : []),
      '',
      '이미 켜져 있는데도 이 메시지가 계속 보이면(새 버전을 설치한 경우) ‘권한 다시 설정’을 누르세요. 예전 권한 기록을 지우고 앱을 다시 시작합니다.',
    ].join('\n'),
  });
  return response === 1 ? 'reset' : 'ok';
}

async function ensurePermissions(): Promise<string | null> {
  if (process.platform !== 'darwin') return null;

  if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
    await probeScreenCapture(); // macOS 권한 요청 창을 띄우고 설정 목록에 실습 녹화기를 올린다
    if (await askAboutPermission('screen') === 'reset') { await resetPermissionsAndRelaunch(); return '앱을 다시 시작합니다.'; }
    return '화면 기록 권한을 켠 뒤 실습 녹화기를 다시 실행하세요.';
  }

  if (!systemPreferences.isTrustedAccessibilityClient(false)) {
    systemPreferences.isTrustedAccessibilityClient(true); // macOS 권한 요청 창(손쉬운 사용 목록에도 등록된다)
    if (await askAboutPermission('input') === 'reset') { await resetPermissionsAndRelaunch(); return '앱을 다시 시작합니다.'; }
    return '손쉬운 사용 권한을 켠 뒤 실습 녹화기를 다시 실행하세요.';
  }
  return null;
}

// ---------- 녹화 영역 선택 ----------
// 모니터마다 선택 화면을 띄우고, 교사가 드래그한(또는 '전체 화면'을 누른) 모니터를 녹화한다.
function selectRegion(): Promise<{ display: Display; region: RectDip } | null> {
  return new Promise(resolve => {
    const displays = screen.getAllDisplays();
    const cursorDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const overlays = displays.map((display, i) => {
      const b = display.bounds;
      const win = new BrowserWindow({
        x: b.x, y: b.y, width: b.width, height: b.height,
        frame: false, transparent: true, alwaysOnTop: true, resizable: false, movable: false, skipTaskbar: true, hasShadow: false,
        webPreferences: { preload: path.join(__dirname, 'preload-ui.js'), contextIsolation: true, sandbox: true },
      });
      win.setAlwaysOnTop(true, 'screen-saver');
      win.setBounds(b); // 일부 환경에서 창이 다른 모니터로 밀리는 것을 막는다
      lockDown(win, pathToFileURL(UI_DIR).toString());
      void win.loadFile(path.join(UI_DIR, 'overlay.html'), {
        query: { monitor: String(i + 1), total: String(displays.length), current: display.id === cursorDisplay.id ? '1' : '0' },
      });
      return { display, win };
    });

    let done = false;
    const finish = (result: { display: Display; region: RectDip } | null) => {
      if (done) return;
      done = true;
      ipcMain.removeHandler('overlay:done');
      for (const o of overlays) if (!o.win.isDestroyed()) o.win.close();
      resolve(result);
    };
    ipcMain.handle('overlay:done', (e, r: RectDip | null) => {
      const o = overlays.find(x => x.win.webContents === e.sender);
      if (!o) return;
      const b = o.display.bounds;
      finish(r && r.width >= 40 && r.height >= 40
        ? { display: o.display, region: { x: b.x + r.x, y: b.y + r.y, width: r.width, height: r.height } }
        : null);
    });
    for (const o of overlays) o.win.on('closed', () => finish(null));
  });
}

// ---------- 화면 스트림(캡처 창) ----------
// 모니터별 화면 소스를 고른다. 소스가 모니터 구분 없이 하나(가상 데스크톱 전체)뿐인 환경이면 전체 영역 기준으로 잘라 낸다.
async function sourceFor(display: Display): Promise<{ id: string; bounds: RectDip; scale: number }> {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  if (sources.length === 0) throw new Error('캡처할 화면을 찾지 못했습니다.');
  const matched = sources.find(s => s.display_id === String(display.id));
  if (matched) return { id: matched.id, bounds: display.bounds, scale: display.scaleFactor };
  const displays = screen.getAllDisplays();
  if (sources.length === displays.length) {
    const i = displays.findIndex(d => d.id === display.id);
    return { id: sources[Math.max(0, i)].id, bounds: display.bounds, scale: display.scaleFactor };
  }
  const x = Math.min(...displays.map(d => d.bounds.x));
  const y = Math.min(...displays.map(d => d.bounds.y));
  const right = Math.max(...displays.map(d => d.bounds.x + d.bounds.width));
  const bottom = Math.max(...displays.map(d => d.bounds.y + d.bounds.height));
  return { id: sources[0].id, bounds: { x, y, width: right - x, height: bottom - y }, scale: display.scaleFactor };
}

async function startCapture(display: Display, region: RectDip): Promise<BrowserWindow> {
  const source = await sourceFor(display);
  const win = new BrowserWindow({
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload-ui.js'), contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  lockDown(win, pathToFileURL(UI_DIR).toString());
  mediaAllowed.add(win.webContents.id);
  win.on('closed', () => mediaAllowed.clear());
  await win.loadFile(path.join(UI_DIR, 'capture.html'));
  const res = await invokeRenderer<{ ok: boolean; error?: string }>(win, 'cap:start', {
    sourceId: source.id,
    display: source.bounds,
    scale: source.scale,
    region,
  });
  if (!res.ok) throw new Error(res.error ?? '화면 스트림을 시작하지 못했습니다.');
  return win;
}

// 렌더러에 요청을 보내고 응답을 기다린다(ipcRenderer.invoke의 반대 방향). 응답은 하나의 리스너가 번호로 나눠 준다.
let reqSeq = 0;
const replies = new Map<number, { wc: Electron.WebContents; resolve: (v: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
ipcMain.on('ui:reply', (e, id: number, value: unknown) => {
  const pending = replies.get(id);
  if (!pending || pending.wc !== e.sender) return;
  clearTimeout(pending.timer);
  replies.delete(id);
  pending.resolve(value);
});

function invokeRenderer<T>(win: BrowserWindow, channel: string, args: unknown, timeoutMs = 8000): Promise<T> {
  const reqId = ++reqSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { replies.delete(reqId); reject(new Error(`${channel} 응답 없음`)); }, timeoutMs);
    replies.set(reqId, { wc: win.webContents, resolve: v => resolve(v as T), timer });
    win.webContents.send(channel, reqId, args);
  });
}

// ---------- 녹화 도구 막대 ----------
function createToolbar(display: Display, region: RectDip): BrowserWindow {
  const w = 620, h = 52;
  const wa = display.workArea;
  const above = region.y - wa.y >= h + 8;
  const x = Math.round(Math.min(Math.max(wa.x + 8, region.x + region.width / 2 - w / 2), wa.x + wa.width - w - 8));
  const y = above ? region.y - h - 6 : wa.y + wa.height - h - 8;
  const bar = new BrowserWindow({
    x, y, width: w, height: h, frame: false, resizable: false, alwaysOnTop: true, skipTaskbar: true, focusable: false,
    transparent: true, hasShadow: false,
    webPreferences: { preload: path.join(__dirname, 'preload-ui.js'), contextIsolation: true, sandbox: true },
  });
  bar.setAlwaysOnTop(true, 'screen-saver');
  bar.setContentProtection(true); // 녹화 화면에 도구 막대가 찍히지 않게 한다(Windows 10 2004+/macOS)
  lockDown(bar, pathToFileURL(UI_DIR).toString());
  void bar.loadFile(path.join(UI_DIR, 'toolbar.html'));
  return bar;
}

// ---------- 입력 훅 ----------
const toDip = (x: number, y: number): Point => (process.platform === 'win32' ? screen.screenToDipPoint({ x, y }) : { x, y });

function elementToDip(el: ElementInfo): RectDip {
  if (process.platform !== 'win32') return el;
  return screen.screenToDipRect(null, { x: Math.round(el.x), y: Math.round(el.y), width: Math.round(el.width), height: Math.round(el.height) });
}

// uiohook-napi는 네이티브 모듈이라 녹화할 때만 불러온다.
type Hook = typeof import('uiohook-napi');
let hook: Hook | null = null;
let keyMapper: ReturnType<typeof createKeyMapper> | null = null;

function loadHook(): Hook {
  if (!hook) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    hook = require('uiohook-napi') as Hook;
    keyMapper = createKeyMapper(hook.UiohookKey as unknown as Record<string, number>);
    const { uIOhook, WheelDirection } = hook;
    uIOhook.on('mousedown', e => onRaw({ type: 'down', x: e.x, y: e.y, button: Number(e.button) }));
    uIOhook.on('mouseup', e => onRaw({ type: 'up', x: e.x, y: e.y, button: Number(e.button) }));
    uIOhook.on('wheel', e => {
      const vertical = e.direction === WheelDirection.VERTICAL;
      const direction = vertical ? (e.rotation > 0 ? 'down' : 'up') : (e.rotation > 0 ? 'right' : 'left');
      onRaw({ type: 'wheel', x: e.x, y: e.y, direction });
    });
    uIOhook.on('keydown', e => {
      const info = keyMapper!(e);
      if (info.printable || info.combo || info.ends) onRaw({ type: 'key', ...info });
    });
  }
  return hook;
}

type RawInput =
  | { type: 'down' | 'up'; x: number; y: number; button: number }
  | { type: 'wheel'; x: number; y: number; direction: 'up' | 'down' | 'left' | 'right' }
  | { type: 'key'; printable: boolean; combo: string | null; ends: boolean };

function onRaw(raw: RawInput) {
  const r = rec;
  if (!r || r.paused) return;
  const t = Date.now();
  const id = ++r.nextId;
  let ev: InputEvent;
  let physical: Point | null = null;
  if (raw.type === 'key') {
    ev = { type: 'key', id, t, printable: raw.printable, combo: raw.combo, ends: raw.ends };
  } else {
    physical = { x: raw.x, y: raw.y };
    const p = toDip(raw.x, raw.y);
    // 도구 막대 클릭, 녹화 영역 밖 클릭은 기록하지 않는다.
    if (inRect(p, r.toolbar.getBounds())) return;
    if (!inRect(p, r.region) && raw.type !== 'up') return;
    ev = raw.type === 'wheel' ? { type: 'wheel', id, t, ...p, direction: raw.direction } : { type: raw.type, id, t, ...p, button: raw.button };
  }

  if (r.frames.size > 60) { // 쓰이지 않은 오래된 프레임 정리
    for (const key of [...r.frames.keys()].slice(0, 30)) { r.frames.delete(key); r.elements.delete(key); }
  }
  if (r.classifier.needsFrame(ev)) {
    r.frames.set(id, invokeRenderer<string | null>(r.capture, 'cap:pin', { id, t }).catch(() => null));
    if (physical && ev.type !== 'key') r.elements.set(id, uia.elementAt(physical.x, physical.y));
  }
  const actions = r.classifier.push(ev);
  for (const a of actions) r.chain = r.chain.then(() => processAction(r, a)).catch(err => console.error('동작 처리 실패', err));
}

function labelFor(el: ElementInfo | null): string | undefined {
  return el ? safeLabel(el.name) : undefined;
}

async function processAction(r: Recording, a: DesktopAction) {
  const image = await (r.frames.get(a.frameId) ?? Promise.resolve(null));
  r.frames.delete(a.frameId);
  const el = await (r.elements.get(a.frameId) ?? Promise.resolve(null));
  r.elements.delete(a.frameId);
  if (!image) return;

  const elRect = el ? elementToDip(el) : null;
  let rect: [number, number, number, number] | null = null;
  const suggestedMasks: [number, number, number, number][] = [];
  let action: Record<string, unknown> = { kind: a.kind };

  if (a.kind === 'key') {
    action = { kind: 'key', keys: a.keys };
  } else if (a.kind === 'type' && !a.point) {
    action = { kind: 'type', inputType: 'text' };
  } else if ('point' in a && a.point) {
    const picked = pickElementRect(elRect, a.point, r.region);
    rect = a.kind === 'scroll' && !picked.fromElement ? [0.05, 0.05, 0.9, 0.9] : normalizeInRegion(picked.rect, r.region);
    if (a.kind === 'drag') {
      const toEl = await uia.elementAt(...physicalOf(a.to));
      const to = pickElementRect(toEl ? elementToDip(toEl) : null, a.to, r.region);
      action = { kind: 'drag', to: normalizeInRegion(to.rect, r.region) ?? rect };
    } else if (a.kind === 'type') {
      action = { kind: 'type', inputType: el?.isPassword ? 'password' : 'text' };
    } else if (a.kind === 'scroll') {
      action = { kind: 'scroll', direction: a.direction };
    }
  }
  if (el?.isPassword && rect) suggestedMasks.push(rect); // 비밀번호 칸은 기본으로 가림

  r.count++;
  deliver({
    image,
    rect,
    viewport: { width: Math.round(r.region.width), height: Math.round(r.region.height), dpr: r.display.scaleFactor },
    target: { tagName: el?.controlType || 'DESKTOP', label: labelFor(el) },
    suggestedMasks,
    action,
    source: 'desktop',
    timestamp: Date.now(),
  });
  broadcastState();
}

function physicalOf(p: Point): [number, number] {
  if (process.platform !== 'win32') return [p.x, p.y];
  const phys = screen.dipToScreenPoint(p);
  return [phys.x, phys.y];
}

// ---------- 녹화 시작/정지 ----------
async function startRecording(): Promise<{ ok: boolean; error?: string }> {
  if (rec) return { ok: true };
  const permissionError = await ensurePermissions();
  if (permissionError) return { ok: false, error: permissionError };

  editorWin?.minimize();
  const selection = await selectRegion();
  if (!selection) {
    editorWin?.restore();
    return { ok: false, error: '녹화를 취소했습니다.' };
  }
  const { display, region } = selection;

  let capture: BrowserWindow | null = null;
  try {
    capture = await startCapture(display, region);
    const toolbar = createToolbar(display, region);
    rec = {
      display, region, classifier: new ActionClassifier(), paused: false, count: 0, capture, toolbar,
      frames: new Map(), elements: new Map(), chain: Promise.resolve(), nextId: 0,
    };
    uia.start();
    loadHook().uIOhook.start();
    globalShortcut.register('CommandOrControl+Shift+F7', manualCapture);
    globalShortcut.register('CommandOrControl+Shift+F8', togglePause);
    globalShortcut.register('CommandOrControl+Shift+F9', () => { void stopRecording(); });
    toolbar.webContents.once('did-finish-load', broadcastState);
    broadcastState();
    return { ok: true };
  } catch (err) {
    capture?.destroy();
    rec?.toolbar.destroy();
    rec = null;
    editorWin?.restore();
    return { ok: false, error: (err as Error).message };
  }
}

// 수동 캡처: 클릭 없이 보여 줄 화면(팝업·완료 화면·안내문)을 지금 한 장면으로 보낸다.
// 앞서 기록 중인 동작이 먼저 처리되도록 같은 순서 줄(chain)에 넣는다.
function manualCapture() {
  const r = rec;
  if (!r || r.paused) return;
  r.chain = r.chain.then(async () => {
    const image = await invokeRenderer<string | null>(r.capture, 'cap:now', {}).catch(() => null);
    if (!image || rec !== r) return;
    r.count++;
    deliver({
      image, rect: null, viewport: { width: Math.round(r.region.width), height: Math.round(r.region.height), dpr: r.display.scaleFactor },
      target: null, suggestedMasks: [], action: { kind: 'show' }, source: 'desktop', timestamp: Date.now(),
    });
    broadcastState();
  }).catch(err => console.error('수동 캡처 실패', err));
}

function togglePause() {
  if (!rec) return;
  rec.paused = !rec.paused;
  broadcastState();
}

async function stopRecording() {
  const r = rec;
  if (!r) return;
  rec = null; // 이후 입력은 무시
  try { hook?.uIOhook.stop(); } catch { /* 이미 멈춤 */ }
  globalShortcut.unregisterAll();
  for (const a of r.classifier.finish()) r.chain = r.chain.then(() => processAction(r, a));
  await r.chain.catch(() => {});

  // 마지막 결과 화면을 종료 단계로 보낸다.
  const last = await invokeRenderer<string | null>(r.capture, 'cap:now', {}).catch(() => null);
  if (last) {
    deliver({
      image: last, rect: null, viewport: { width: Math.round(r.region.width), height: Math.round(r.region.height), dpr: r.display.scaleFactor },
      target: null, suggestedMasks: [], action: null, source: 'desktop', timestamp: Date.now(),
    });
  }
  r.capture.destroy();
  r.toolbar.destroy();
  broadcastState();
  updatesOnIdle(); // 녹화 중에 미뤄 둔 업데이트 안내
  if (editorWin) {
    editorWin.restore();
    editorWin.focus();
  }
}

// ---------- 따라 하기(분할 화면) ----------
// 왼쪽: 안내(지금 프로젝트의 학생 화면, 또는 학생용 실습 주소), 오른쪽: 실제 사이트(일반 브라우저처럼 동작).
// 왼쪽 안내의 🔗 링크(window.open(url, 'walksim-real'))는 오른쪽에 연다.
// 실제 사이트는 앱과 다른 세션(persist:walksim-real)에서 열어 앱의 저장소·권한과 섞이지 않게 한다.
const PREVIEW_GUIDE = 'walksim://app/player/index.html?preview=1&host=desktop';
const SPLIT_BAR = 48;
const GUIDE_RATIO = 0.44;
interface SplitView { win: BrowserWindow; guide: WebContentsView; real: WebContentsView }
let split: SplitView | null = null;

const isWebUrl = (url: string) => { try { const u = new URL(url); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; } };

function guideAddress(lessonUrl: string | null): string {
  if (!lessonUrl) return PREVIEW_GUIDE;
  const u = new URL(lessonUrl);
  u.searchParams.set('host', 'desktop');
  return u.toString();
}

function sendSplitState() {
  if (!split) return;
  const wc = split.real.webContents;
  const url = wc.getURL();
  split.win.webContents.send('split:state', {
    url: url.startsWith('data:') ? '' : url,
    canBack: wc.navigationHistory.canGoBack(),
    canForward: wc.navigationHistory.canGoForward(),
    guideRatio: GUIDE_RATIO,
  });
}

function openReal(url: string) {
  if (!split || !isWebUrl(url)) return;
  void split.real.webContents.loadURL(url).catch(() => {});
}

function openSplit(lessonUrl: string | null = null) {
  if (split) {
    void split.guide.webContents.loadURL(guideAddress(lessonUrl));
    split.win.show();
    split.win.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 1500, height: 940, title: '실습 녹화기 — 따라 하기', backgroundColor: '#111827',
    webPreferences: { preload: path.join(__dirname, 'preload-split.js'), contextIsolation: true, sandbox: true },
  });
  lockDown(win, pathToFileURL(UI_DIR).toString());
  const guide = new WebContentsView({ webPreferences: { contextIsolation: true, sandbox: true } });
  const realSession = session.fromPartition('persist:walksim-real');
  realSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'fullscreen' || permission === 'clipboard-sanitized-write'));
  const real = new WebContentsView({ webPreferences: { contextIsolation: true, sandbox: true, session: realSession } });
  win.contentView.addChildView(guide);
  win.contentView.addChildView(real);
  split = { win, guide, real };

  const layout = () => {
    const { width, height } = win.getContentBounds();
    const left = Math.round(width * GUIDE_RATIO);
    guide.setBounds({ x: 0, y: SPLIT_BAR, width: left, height: height - SPLIT_BAR });
    real.setBounds({ x: left + 4, y: SPLIT_BAR, width: width - left - 4, height: height - SPLIT_BAR });
  };
  layout();
  win.on('resize', layout);

  // 안내: 앱의 학생 화면이나 실습 주소 안에서만 이동하고, 그 밖의 웹 주소는 오른쪽에 연다.
  guide.webContents.on('will-navigate', (e, url) => {
    const current = guide.webContents.getURL();
    const sameLesson = url.startsWith('walksim://app/player/') || (isWebUrl(current) && new URL(url).origin === new URL(current).origin);
    if (sameLesson) return;
    e.preventDefault();
    openReal(url);
  });
  guide.webContents.setWindowOpenHandler(({ url }) => { openReal(url); return { action: 'deny' }; });
  // 실제 사이트의 새 창(target=_blank)은 같은 칸에서 연다.
  real.webContents.setWindowOpenHandler(({ url }) => { openReal(url); return { action: 'deny' }; });
  for (const ev of ['did-navigate', 'did-navigate-in-page', 'did-finish-load'] as const) real.webContents.on(ev as 'did-navigate', sendSplitState);

  win.on('closed', () => {
    guide.webContents.close();
    real.webContents.close();
    split = null;
  });
  void win.loadFile(path.join(UI_DIR, 'split.html')).then(sendSplitState);
  void guide.webContents.loadURL(guideAddress(lessonUrl));
  void real.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    '<body style="font-family:system-ui,sans-serif;color:#6b7280;display:flex;align-items:center;justify-content:center;height:90vh;text-align:center">'
    + '<p>왼쪽 안내의 <b>🔗 실제 사이트에서 열기</b>를 누르거나<br>위 주소 칸에 사이트 주소를 입력하세요.</p></body>',
  ));
}

// ---------- 미리보기(학생 화면만) ----------
// 따라 하기 창과 달리 실제 사이트 칸 없이 지금 프로젝트의 학생 화면만 크게 연다.
// 안내의 🔗 링크(실제 사이트 주소)는 기본 웹브라우저로 연다.
let previewWin: BrowserWindow | null = null;

function openPreviewWindow() {
  if (previewWin) {
    void previewWin.loadURL(PREVIEW_GUIDE);
    previewWin.show();
    previewWin.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 1280, height: 860, title: '실습 녹화기 — 미리보기', backgroundColor: '#111827',
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  previewWin = win;
  lockDown(win, 'walksim://app/player/');
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('page-title-updated', e => e.preventDefault()); // 창 제목은 '실습 녹화기 — 미리보기'로 유지
  win.on('closed', () => { previewWin = null; });
  void win.loadURL(PREVIEW_GUIDE);
}

function registerSplitIpc() {
  const fromBar = (e: Electron.IpcMainEvent) => !!split && e.sender === split.win.webContents;
  ipcMain.handle('split:open', e => { if (e.sender === editorWin?.webContents) openSplit(null); });
  ipcMain.handle('preview:open', e => { if (e.sender === editorWin?.webContents) openPreviewWindow(); });
  ipcMain.on('split:go', (e, url: unknown) => { if (fromBar(e) && typeof url === 'string') openReal(url); });
  ipcMain.on('split:back', e => { if (fromBar(e)) split!.real.webContents.navigationHistory.goBack(); });
  ipcMain.on('split:forward', e => { if (fromBar(e)) split!.real.webContents.navigationHistory.goForward(); });
  ipcMain.on('split:reload', e => { if (fromBar(e)) split!.real.webContents.reload(); });
  ipcMain.on('split:external', e => {
    const url = split?.real.webContents.getURL() ?? '';
    if (fromBar(e) && isWebUrl(url)) void shell.openExternal(url);
  });
  ipcMain.on('split:guide', (e, url: unknown) => {
    if (!fromBar(e)) return;
    if (url === null) openSplit(null);
    else if (typeof url === 'string' && url.startsWith('https://') && isWebUrl(url)) openSplit(url);
  });
}

// ---------- 프로그램 정보·오류 신고 (도움말 메뉴) ----------
// 기본 메뉴(파일·편집·보기·창)는 그대로 두고 도움말에 '오류 신고'와 '프로그램 정보'만 넣는다.
// 오류 신고는 기본 웹브라우저로 연다(앱 창에 외부 스크립트를 넣지 않는다). 주소에는 버전과 화면 이름만 붙인다.
function currentScreen(): string {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && split?.win === focused) return '데스크톱 앱 · 따라 하기 창';
  if (focused && previewWin === focused) return '데스크톱 앱 · 미리보기 창';
  if (rec) return '데스크톱 앱 · 녹화 중';
  return '데스크톱 앱 · 편집기';
}

function openBugReport() {
  void shell.openExternal(bugReportUrl(app.getVersion(), currentScreen()));
}

async function showAbout() {
  if (process.platform === 'darwin') { app.showAboutPanel(); return; }
  const { response } = await dialog.showMessageBox({
    type: 'info',
    title: `${APP_NAME} 정보`,
    message: APP_NAME,
    detail: `버전 ${app.getVersion()}\n제작: ${APP_AUTHOR}\n\n오류나 개선할 점은 도움말 → ‘오류 신고·개선 제안’으로 보내 주세요.`,
    buttons: ['확인', '오류 신고…'],
    defaultId: 0,
  });
  if (response === 1) openBugReport();
}

function setupMenu() {
  app.setAboutPanelOptions({ applicationName: APP_NAME, applicationVersion: app.getVersion(), copyright: `제작: ${APP_AUTHOR}` });
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' } as MenuItemConstructorOptions] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    {
      role: 'help',
      label: '도움말',
      submenu: [
        { label: '🐞 오류 신고·개선 제안…', click: openBugReport },
        { type: 'separator' },
        { label: '업데이트 확인…', click: () => { void checkForUpdates(true); } },
        {
          label: '자동으로 업데이트 확인',
          type: 'checkbox',
          checked: autoUpdateEnabled(),
          enabled: updatesSupported(),
          click: item => setAutoUpdateEnabled(item.checked),
        },
        { type: 'separator' },
        { label: `${APP_NAME} 정보`, click: () => { void showAbout(); } },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- IPC ----------
function registerIpc() {
  ipcMain.on('app:version', e => { e.returnValue = app.getVersion(); });
  ipcMain.on('editor:ready', e => {
    if (e.sender !== editorWin?.webContents) return;
    editorReady = true;
    while (queue.length) sendToEditor('rec:capture', queue.shift());
    broadcastState();
  });
  // 운영체제 보안 저장소를 쓸 수 없으면(null) 에디터가 브라우저 방식 키로 대신한다.
  const secureAvailable = () => safeStorage.isEncryptionAvailable()
    && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');
  ipcMain.handle('secure:protect', (e, plain: string) => {
    if (e.sender !== editorWin?.webContents || typeof plain !== 'string' || !secureAvailable()) return null;
    return safeStorage.encryptString(plain).toString('base64');
  });
  ipcMain.handle('secure:unprotect', (e, wrapped: string) => {
    if (e.sender !== editorWin?.webContents || typeof wrapped !== 'string' || !secureAvailable()) return null;
    try { return safeStorage.decryptString(Buffer.from(wrapped, 'base64')); } catch { return null; }
  });
  ipcMain.handle('rec:start', e => (e.sender === editorWin?.webContents ? startRecording() : { ok: false }));
  ipcMain.handle('rec:stop', async e => { if (e.sender === editorWin?.webContents) await stopRecording(); });
  ipcMain.on('toolbar:pause', e => { if (rec && e.sender === rec.toolbar.webContents) togglePause(); });
  ipcMain.on('toolbar:stop', e => { if (rec && e.sender === rec.toolbar.webContents) void stopRecording(); });
  ipcMain.on('toolbar:shot', e => { if (rec && e.sender === rec.toolbar.webContents) manualCapture(); });
  registerSplitIpc();
}

// 화면 캡처 창만 화면 스트림을 쓸 수 있게 하고, 나머지 권한 요청은 거절한다.
function restrictPermissions() {
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    callback(permission === 'media' && mediaAllowed.has(wc.id));
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission) => permission === 'media' && !!wc && mediaAllowed.has(wc.id));
}

app.whenReady().then(async () => {
  await offerMoveToApplications();
  serveApp();
  restrictPermissions();
  registerIpc();
  setupMenu();
  initUpdates(() => !!rec);
  createEditor();
  app.on('activate', () => { if (!editorWin) createEditor(); });
});

app.on('window-all-closed', () => {
  if (rec) void stopRecording();
  uia.stop();
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  try { hook?.uIOhook.stop(); } catch { /* 무시 */ }
  uia.stop();
});
