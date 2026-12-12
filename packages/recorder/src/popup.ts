import { APP_AUTHOR, bugReportUrl } from '@walksim/shared/feedback';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const startBtn = $<HTMLButtonElement>('start-btn');
const stopBtn = $<HTMLButtonElement>('stop-btn');
const shotBtn = $<HTMLButtonElement>('shot-btn');
const editorBtn = $<HTMLButtonElement>('editor-btn');
const dummyCheck = $<HTMLInputElement>('dummy-check');
const statusEl = $('status');

let currentTabId: number | undefined;

function render(recordingTabId: number | null) {
  const recordingHere = recordingTabId !== null && recordingTabId === currentTabId;
  startBtn.hidden = recordingHere;
  stopBtn.hidden = !recordingHere;
  shotBtn.hidden = !recordingHere;
  $('prep').hidden = recordingHere;
  startBtn.disabled = !dummyCheck.checked;
  startBtn.textContent = recordingTabId !== null && !recordingHere ? '이 탭으로 녹화 옮기기' : '이 탭 녹화 시작';
  statusEl.textContent = recordingHere ? '● 녹화 중 — 화면을 클릭하면 에디터 검수함으로 전달됩니다. 클릭 없이 보여 줄 화면은 ‘지금 화면 캡처’(Alt+Shift+S).' : '';
}

async function refresh() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab?.id;
  const state = await chrome.runtime.sendMessage({ action: 'GET_STATE' });
  render(state?.recordingTabId ?? null);
}

dummyCheck.addEventListener('change', () => { startBtn.disabled = !dummyCheck.checked; });

startBtn.addEventListener('click', async () => {
  if (currentTabId === undefined) return;
  statusEl.textContent = '시작하는 중…';
  const res = await chrome.runtime.sendMessage({ action: 'START_RECORDING', tabId: currentTabId });
  if (!res?.ok) {
    statusEl.textContent = res?.error ?? '녹화를 시작하지 못했습니다.';
    return;
  }
  await refresh();
});

stopBtn.addEventListener('click', async () => {
  statusEl.textContent = '마지막 화면을 캡처하는 중…';
  await chrome.runtime.sendMessage({ action: 'STOP_RECORDING' });
  await refresh();
  statusEl.textContent = '녹화를 마쳤습니다. 에디터 검수함에서 확인하세요.';
});

shotBtn.addEventListener('click', async () => {
  // 팝업은 캡처에 찍히지 않지만, 화면을 가리지 않도록 먼저 닫고 백그라운드에서 찍는다.
  chrome.runtime.sendMessage({ action: 'MANUAL_CAPTURE' }).catch(() => {});
  setTimeout(() => window.close(), 60);
});

editorBtn.addEventListener('click', () => chrome.runtime.sendMessage({ action: 'OPEN_EDITOR' }));

// 프로그램 정보·오류 신고: 새 탭으로 제작자의 오류 취합 센터를 연다(버전과 화면 이름만 붙인다).
const version = chrome.runtime.getManifest().version;
$('about-text').textContent = `v${version} · 제작: ${APP_AUTHOR}`;
$('bug-link').addEventListener('click', e => {
  e.preventDefault();
  void chrome.tabs.create({ url: bugReportUrl(version, '크롬 확장 팝업') });
});

void refresh();
