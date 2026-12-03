'use strict';

// review-hub のセッション状態管理。状態はすべて ~/.review-hub/ 配下のファイルで持つ。
// CLI とサーバの双方が session.json を書くため、書き込みは tmp+rename の
// アトミック置換 + mkdir ベースの簡易ロックで直列化する（agent-review-kit と同思想）。

const fs = require('fs');
const os = require('os');
const path = require('path');

const HUB_ROOT = process.env.REVIEW_HUB_STATE_DIR || path.join(os.homedir(), '.review-hub');

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TAB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TAB_TYPES = ['ark-doc', 'ark-diff', 'static'];
const UNIT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UNIT_STATES = ['pending', 'started', 'mr-created', 'done'];

// 既定フェーズ（計画→実装→PR の流れ）。フローに合わせて start --phases で差し替え可
const DEFAULT_PHASES = ['計画', '実装', '差分レビュー', 'E2E', 'PR'];

function hubRoot() {
  return HUB_ROOT;
}

function serverJsonPath() {
  return path.join(HUB_ROOT, 'server.json');
}

function sessionsDir() {
  return path.join(HUB_ROOT, 'sessions');
}

function sessionDir(id) {
  return path.join(sessionsDir(), id);
}

function sessionJsonPath(id) {
  return path.join(sessionDir(id), 'session.json');
}

function docspaceDir(id) {
  return path.join(sessionDir(id), 'docspace');
}

function eventsPath(id) {
  return path.join(sessionDir(id), 'events.jsonl');
}

function validateSessionId(id) {
  if (!id || !SESSION_ID_RE.test(id)) {
    throw new Error(`invalid session id: ${JSON.stringify(id)} (allowed: ${SESSION_ID_RE})`);
  }
}

function validateTabId(id) {
  if (!id || !TAB_ID_RE.test(id)) {
    throw new Error(`invalid tab id: ${JSON.stringify(id)} (allowed: ${TAB_ID_RE})`);
  }
}

function validateUnitKey(key) {
  if (!key || !UNIT_KEY_RE.test(key)) {
    throw new Error(`invalid unit key: ${JSON.stringify(key)} (allowed: ${UNIT_KEY_RE})`);
  }
}

function validateUnitState(state) {
  if (!UNIT_STATES.includes(state)) {
    throw new Error(`invalid unit state: ${JSON.stringify(state)} (allowed: ${UNIT_STATES.join(', ')})`);
  }
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// mkdir ロック。保持側が死んだ場合に備え、古いロックは奪う。
const LOCK_RETRY_MS = 25;
const LOCK_RETRIES = 200; // 最大 5 秒
const LOCK_STALE_MS = 5000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock(id, fn) {
  const lockDir = path.join(sessionDir(id), '.lock');
  fs.mkdirSync(sessionDir(id), { recursive: true });
  let acquired = false;
  for (let i = 0; i < LOCK_RETRIES; i += 1) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmdirSync(lockDir);
          continue;
        }
      } catch {
        continue; // 消えた直後なら次のループで取れる
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
  if (!acquired) throw new Error(`could not acquire lock for session ${id}`);
  try {
    return fn();
  } finally {
    try {
      fs.rmdirSync(lockDir);
    } catch {
      /* ignore */
    }
  }
}

// イベントログ（events.jsonl）。状況再構築（status コマンド・再開手順）用の補助情報で、
// 書けなくても本体の状態更新は止めない
function appendEvent(id, type, data) {
  const line = JSON.stringify({ at: new Date().toISOString(), type, ...data });
  try {
    fs.appendFileSync(eventsPath(id), `${line}\n`);
  } catch {
    /* ignore */
  }
}

function readEvents(id, limit = 20) {
  let raw;
  try {
    raw = fs.readFileSync(eventsPath(id), 'utf8');
  } catch {
    return [];
  }
  const lines = raw.split('\n').filter(Boolean);
  const tail = limit > 0 ? lines.slice(-limit) : lines;
  return tail
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function loadSession(id) {
  validateSessionId(id);
  return readJson(sessionJsonPath(id));
}

function requireSession(id) {
  const session = loadSession(id);
  if (!session) {
    throw new Error(`session not found: ${id}. Run \`review-hub start --session ${id}\` first.`);
  }
  return session;
}

function listSessions() {
  let entries = [];
  try {
    entries = fs.readdirSync(sessionsDir());
  } catch {
    return [];
  }
  const sessions = [];
  for (const name of entries) {
    const session = readJson(sessionJsonPath(name));
    if (session) sessions.push(session);
  }
  sessions.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return sessions;
}

function createSession(id, title, phases, skill) {
  validateSessionId(id);
  const result = withLock(id, () => {
    const existing = readJson(sessionJsonPath(id));
    if (existing) {
      // 再実行は上書きせず既存を返す（同一チケットのフロー再開を想定）。
      // phases はフェーズ列の後付け・差し替え用に更新を許す
      let changed = false;
      if (title && existing.title !== title) {
        existing.title = title;
        changed = true;
      }
      if (Array.isArray(phases) && phases.length) {
        existing.phases = phases;
        changed = true;
      }
      if (skill) {
        existing.skill = { ...skill, setAt: new Date().toISOString() };
        changed = true;
      }
      if (changed) atomicWriteJson(sessionJsonPath(id), existing);
      return { session: existing, created: false };
    }
    fs.mkdirSync(docspaceDir(id), { recursive: true });
    const session = {
      id,
      title: title || id,
      createdAt: new Date().toISOString(),
      docspaceDir: docspaceDir(id),
      phases: Array.isArray(phases) && phases.length ? phases : DEFAULT_PHASES.slice(),
      status: { phase: null, note: null, updatedAt: null },
      waiting: { items: [], updatedAt: null },
      interrupted: null,
      skill: skill ? { ...skill, setAt: new Date().toISOString() } : null,
      units: [],
      unitsPlanTab: null,
      tabs: [],
    };
    atomicWriteJson(sessionJsonPath(id), session);
    return { session, created: true };
  });
  if (result.created) appendEvent(id, 'session-created', { title: result.session.title });
  return result;
}

function mutateSession(id, fn) {
  validateSessionId(id);
  return withLock(id, () => {
    const session = readJson(sessionJsonPath(id));
    if (!session) throw new Error(`session not found: ${id}`);
    const result = fn(session);
    atomicWriteJson(sessionJsonPath(id), session);
    return result !== undefined ? result : session;
  });
}

function normalizeTab(input) {
  validateTabId(input.id);
  if (!TAB_TYPES.includes(input.type)) {
    throw new Error(`invalid tab type: ${input.type} (allowed: ${TAB_TYPES.join(', ')})`);
  }
  const tab = {
    id: input.id,
    title: input.title || input.id,
    type: input.type,
  };
  if (input.type === 'ark-doc') {
    if (!input.projectDir || !input.docId) throw new Error('ark-doc tab requires --project-dir and --doc-id');
    tab.projectDir = path.resolve(input.projectDir);
    tab.docId = input.docId;
  } else if (input.type === 'ark-diff') {
    if (!input.projectDir) throw new Error('ark-diff tab requires --project-dir');
    tab.projectDir = path.resolve(input.projectDir);
  } else if (input.type === 'static') {
    if (!input.path) throw new Error('static tab requires --path');
    tab.path = path.resolve(input.path);
    tab.entry = input.entry || 'index.html';
    if (!fs.existsSync(tab.path)) throw new Error(`static tab path not found: ${tab.path}`);
  }
  if (input.approvalLabel) {
    tab.approval = { required: true, label: input.approvalLabel, approvedAt: null, note: null };
  }
  return tab;
}

function addTab(sessionId, input) {
  const tab = normalizeTab(input);
  const result = mutateSession(sessionId, (session) => {
    const idx = session.tabs.findIndex((t) => t.id === tab.id);
    if (idx >= 0) {
      // 既存タブは承認状態を保ったまま定義を更新する（再登録 = 更新）
      const prev = session.tabs[idx];
      if (prev.approval && tab.approval) tab.approval = prev.approval;
      if (prev.hidden) tab.hidden = true; // 非表示はユーザーの選択なので定義更新では戻さない
      session.tabs[idx] = tab;
      return { tab, updated: true };
    }
    session.tabs.push(tab);
    return { tab, updated: false };
  });
  appendEvent(sessionId, result.updated ? 'tab-updated' : 'tab-added', { tabId: tab.id, title: tab.title });
  return result;
}

function removeTab(sessionId, tabId) {
  validateTabId(tabId);
  const result = mutateSession(sessionId, (session) => {
    const before = session.tabs.length;
    session.tabs = session.tabs.filter((t) => t.id !== tabId);
    return { removed: session.tabs.length < before };
  });
  if (result.removed) appendEvent(sessionId, 'tab-removed', { tabId });
  return result;
}

// タブの非表示（ブラウザの右クリック / CLI）。表示上の好みだが、エージェントが
// 「非表示のタブ宛のコメント待ち受けは要らない」と判断できるよう session.json に持つ
function setTabHidden(sessionId, tabId, hidden, source) {
  validateTabId(tabId);
  const result = mutateSession(sessionId, (session) => {
    const tab = session.tabs.find((t) => t.id === tabId);
    if (!tab) throw new Error(`tab not found: ${tabId}`);
    const changed = Boolean(tab.hidden) !== Boolean(hidden);
    if (hidden) tab.hidden = true;
    else delete tab.hidden;
    return { tab, changed };
  });
  if (result.changed) appendEvent(sessionId, hidden ? 'tab-hidden' : 'tab-shown', { tabId, source: source || 'cli' });
  return result;
}

// wait-comments の要否判定用: ark タブを projectDir（= waiter のスコープ）ごとに束ね、
// そのスコープのタブがすべて非表示かを返す
function waiterScopes(session) {
  const byDir = new Map();
  for (const t of session.tabs) {
    if (t.type !== 'ark-doc' && t.type !== 'ark-diff') continue;
    if (!byDir.has(t.projectDir)) byDir.set(t.projectDir, []);
    byDir.get(t.projectDir).push(t);
  }
  return Array.from(byDir, ([projectDir, tabs]) => ({
    projectDir,
    tabs: tabs.map((t) => t.id),
    hiddenTabs: tabs.filter((t) => t.hidden).map((t) => t.id),
    allHidden: tabs.every((t) => t.hidden),
  }));
}

// delivery: ブラウザ承認で ark に投稿した承認コメントの所在 { projectDir, commentId }。
// hub がエージェントの受信（open → seen）を表示するために持つ。CLI 承認では無い
function approveTab(sessionId, tabId, note, source, delivery) {
  const result = mutateSession(sessionId, (session) => {
    const tab = session.tabs.find((t) => t.id === tabId);
    if (!tab) throw new Error(`tab not found: ${tabId}`);
    if (!tab.approval) {
      tab.approval = { required: true, label: null, approvedAt: null, note: null };
    }
    tab.approval.approvedAt = new Date().toISOString();
    tab.approval.note = note || null;
    tab.approval.delivery = delivery || null;
    return { tab };
  });
  appendEvent(sessionId, 'approved', {
    tabId,
    label: result.tab.approval.label,
    note: result.tab.approval.note,
    source: source || 'cli',
    delivery: result.tab.approval.delivery,
  });
  return result;
}

// ステータス（フェーズ + 作業メモ）。phase は session.phases のいずれかに限定し、
// ステータスバーのフェーズ進行表示と必ず対応させる
function setStatus(sessionId, { phase, note }) {
  const result = mutateSession(sessionId, (session) => {
    if (!Array.isArray(session.phases)) session.phases = [];
    if (!session.status) session.status = { phase: null, note: null, updatedAt: null };
    if (phase !== undefined) {
      if (session.phases.length && !session.phases.includes(phase)) {
        throw new Error(`unknown phase: ${phase} (allowed: ${session.phases.join(', ')})`);
      }
      session.status.phase = phase;
    }
    if (note !== undefined) session.status.note = note;
    session.status.updatedAt = new Date().toISOString();
    return { status: session.status };
  });
  appendEvent(sessionId, 'status', { phase: result.status.phase, note: result.status.note });
  return result;
}

// 実行中のスキル（名前と SKILL.md のパス）。【開始】ボタンの指示文（読み直す SKILL.md）と
// status に使う。null で解除
function setSkill(sessionId, skill) {
  const result = mutateSession(sessionId, (session) => {
    session.skill = skill ? { ...skill, setAt: new Date().toISOString() } : null;
    return { skill: session.skill };
  });
  appendEvent(sessionId, 'skill', { skill: result.skill });
  return result;
}

// 作業の単位（MR1・MR2… など）の一覧を置き換えた結果を返す。同じ key の既存の
// state・mr・startedAt・updatedAt は引き継ぐ（説明だけ直したときに状態が消えないように）。
// units: [{ key, label }]
function mergeUnits(prevUnits, units, now) {
  const seen = new Set();
  for (const u of units) {
    validateUnitKey(u && u.key);
    if (seen.has(u.key)) throw new Error(`duplicate unit key: ${u.key}`);
    seen.add(u.key);
    if (typeof u.label !== 'string' || !u.label.trim()) throw new Error(`unit label is required: ${u.key}`);
  }
  const prev = new Map((Array.isArray(prevUnits) ? prevUnits : []).map((u) => [u.key, u]));
  return units.map((u) => {
    const p = prev.get(u.key);
    return {
      key: u.key,
      label: u.label.trim(),
      state: p && UNIT_STATES.includes(p.state) ? p.state : 'pending',
      mr: (p && p.mr) || null,
      updatedAt: (p && p.updatedAt) || now,
      startedAt: (p && p.startedAt) || null,
    };
  });
}

// planTab: 開始ボタンの【開始】コメントを投稿する計画タブの id（unitsPlanTab に持つ）。
// undefined なら前回の値を引き継ぎ（units の state と同じく、指定し忘れで消えないように）、null なら消す。
// 指定したタブがそのセッションに登録済みの ark-doc タブでなければ何も保存せずにエラーにする。
// display: 一覧の見出し（title）・開始ボタンの文言（startButton）・【開始】コメントの本文（startMessage）。
// 実装フロー以外（レビュー依頼の一覧など）で使うときに差し替える。各項目は planTab と同じく
// undefined なら前回の値を引き継ぎ、null なら既定の文言に戻す
function setUnits(sessionId, units, planTab, display) {
  if (typeof planTab === 'string') validateTabId(planTab);
  const result = mutateSession(sessionId, (session) => {
    if (typeof planTab === 'string') {
      const tab = session.tabs.find((t) => t.id === planTab);
      if (!tab) throw new Error(`tab not found: ${planTab}`);
      if (tab.type !== 'ark-doc') throw new Error(`plan tab must be an ark-doc tab: ${planTab} (${tab.type})`);
    }
    session.units = mergeUnits(session.units, units, new Date().toISOString());
    if (planTab !== undefined) session.unitsPlanTab = planTab;
    else if (session.unitsPlanTab === undefined) session.unitsPlanTab = null;
    session.unitsDisplay = mergeUnitsDisplay(session.unitsDisplay, display);
    return { units: session.units, planTab: session.unitsPlanTab, display: session.unitsDisplay };
  });
  appendEvent(sessionId, 'units', {
    units: result.units.map((u) => ({ key: u.key, label: u.label, state: u.state })),
    planTab: result.planTab,
  });
  return result;
}

const UNITS_DISPLAY_KEYS = ['title', 'startButton', 'startMessage'];

function mergeUnitsDisplay(prev, display) {
  const next = { title: null, startButton: null, startMessage: null, ...(prev || {}) };
  for (const key of UNITS_DISPLAY_KEYS) {
    const value = display ? display[key] : undefined;
    if (value === undefined) continue;
    if (value !== null && (typeof value !== 'string' || !value.trim())) {
      throw new Error(`units display ${key} must be a non-empty string`);
    }
    next[key] = value;
  }
  return next;
}

// 開始ボタンの【開始】コメントの投稿先の計画タブ（unitsPlanTab の ark-doc タブ）。
// 未設定、またはタブが削除済みなら null（docspace の全体コメントに投稿する）
function unitsPlanTabOf(session) {
  if (!session || !session.unitsPlanTab) return null;
  return (session.tabs || []).find((t) => t.id === session.unitsPlanTab && t.type === 'ark-doc') || null;
}

// 作業の単位の状態。mr は undefined なら据え置き。started は最初に着手した時刻を startedAt に残し、
// pending に戻したときは消す（もう一度開始ボタンを押せるようにする）
function setUnitState(sessionId, key, { state, mr }, source, delivery) {
  validateUnitKey(key);
  validateUnitState(state);
  const result = mutateSession(sessionId, (session) => {
    const unit = (session.units || []).find((u) => u.key === key);
    if (!unit) throw new Error(`unit not found: ${key}`);
    const now = new Date().toISOString();
    unit.state = state;
    if (mr !== undefined) unit.mr = mr || null;
    if (state === 'started' && !unit.startedAt) unit.startedAt = now;
    if (state === 'pending') unit.startedAt = null;
    unit.updatedAt = now;
    return { unit };
  });
  appendEvent(sessionId, 'unit-state', {
    key,
    state: result.unit.state,
    mr: result.unit.mr,
    source: source || 'cli',
    ...(delivery ? { delivery } : {}),
  });
  return result;
}

// 返事待ち一覧（ユーザーの返事を待っている事項）。中身はエージェントが書いたものだけで、
// 承認状態・コメント件数など hub が持つ情報とは混ぜない。set-waiting のたびに丸ごと置き換える。
// items: [{ text, tabId? }]。tabId はそのセッションに登録済みのタブに限る
function setWaiting(sessionId, items) {
  for (const item of items) {
    if (!item || typeof item.text !== 'string' || !item.text.trim()) throw new Error('waiting item text is required');
    if (item.tabId !== undefined) validateTabId(item.tabId);
  }
  const result = mutateSession(sessionId, (session) => {
    for (const item of items) {
      if (item.tabId !== undefined && !session.tabs.some((t) => t.id === item.tabId)) {
        throw new Error(`tab not found: ${item.tabId}`);
      }
    }
    session.waiting = {
      items: items.map((item) => (item.tabId !== undefined ? { text: item.text.trim(), tabId: item.tabId } : { text: item.text.trim() })),
      updatedAt: new Date().toISOString(),
    };
    return { waiting: session.waiting };
  });
  appendEvent(sessionId, 'waiting', { items: result.waiting.items });
  return result;
}

// 中断（ブラウザの中断ボタン / CLI）。互換用の wait-approval はこれを検知して interrupted を返す
function interruptSession(sessionId, note, source) {
  const result = mutateSession(sessionId, (session) => {
    session.interrupted = { at: new Date().toISOString(), note: note || null };
    return { interrupted: session.interrupted };
  });
  appendEvent(sessionId, 'interrupted', { note: result.interrupted.note, source: source || 'cli' });
  return result;
}

function resumeSession(sessionId) {
  const result = mutateSession(sessionId, (session) => {
    const previous = session.interrupted || null;
    session.interrupted = null;
    // 中断メモは再開後もブラウザ（ヘッダの中断メモボタン）から参照できるよう保持する
    if (previous) session.lastInterrupt = previous;
    return { previous };
  });
  if (result.previous) appendEvent(sessionId, 'resumed', { interruptedAt: result.previous.at });
  return { resumed: true, previousInterrupt: result.previous };
}

function loadServerInfo() {
  return readJson(serverJsonPath());
}

function writeServerInfo(info) {
  atomicWriteJson(serverJsonPath(), info);
}

function removeServerInfo() {
  try {
    fs.unlinkSync(serverJsonPath());
  } catch {
    /* ignore */
  }
}

module.exports = {
  hubRoot,
  serverJsonPath,
  sessionDir,
  docspaceDir,
  loadSession,
  requireSession,
  listSessions,
  createSession,
  mutateSession,
  addTab,
  removeTab,
  approveTab,
  setTabHidden,
  waiterScopes,
  setStatus,
  setSkill,
  mergeUnits,
  setUnits,
  unitsPlanTabOf,
  setUnitState,
  setWaiting,
  interruptSession,
  resumeSession,
  appendEvent,
  readEvents,
  loadServerInfo,
  writeServerInfo,
  removeServerInfo,
  validateSessionId,
  validateTabId,
  validateUnitKey,
  UNIT_STATES,
  DEFAULT_PHASES,
};
