#!/usr/bin/env node
'use strict';

// review-hub CLI。すべてのコマンドが JSON を stdout に出す（LLM から扱いやすくするため）。
// セッション状態は ~/.review-hub/ のファイルを直接読み書きし、サーバ未起動でも
// serve 以外のコマンドは機能する。

const store = require('../lib/session');

function usage() {
  return [
    'usage: review-hub <command> [options]',
    '',
    '  serve [--port N]                                 hub サーバを起動（フォアグラウンド常駐）',
    '  start --session <id> [--title <t>]               セッション作成（docspace も作成、既存なら再利用）',
    '        [--phases <a,b,c>]                          フェーズ列（省略時: 計画,実装,差分レビュー,E2E,PR）',
    '        [--skill <name> --skill-path <SKILL.md>]    実行中のスキル（【開始】ボタンの指示文と status に使う）',
    '  set-skill --session <id> --skill <name> --skill-path <SKILL.md>  実行中のスキルを設定する',
    '  set-skill --session <id> --clear               実行中のスキルを外す（フロー完了時）',
    '  set-status --session <id> [--phase <p>] [--note <t>]  現在フェーズ・作業メモを更新（ステータスバーに表示）',
    '  set-waiting --session <id> --item <文> [--item <tabId>::<文> ...]  返事待ち一覧を丸ごと置き換える（ステータスバーに表示）',
    '  set-waiting --session <id> --clear              返事待ち一覧を空にする',
    '  set-units --session <id> --unit "<key>:<label>" [--unit ...]  作業の単位（MR1・MR2…）を丸ごと置き換える（同じ key の状態は引き継ぐ。ステータスバーに開始ボタン）',
    '            [--plan-tab <tabId>]                  開始ボタンの【開始】コメントを投稿する計画タブ（登録済みの ark-doc タブ。省略時は前回の値を引き継ぐ。無ければ docspace の全体コメント）',
    '            [--units-title <t>] [--start-button <t>] [--start-message <t>]  一覧の見出し・開始ボタンの文言・【開始】コメントの本文（{key}・{label} を置き換える）を差し替える。省略時は前回の値を引き継ぐ',
    '  set-units --session <id> --clear                作業の単位・plan-tab・見出しと文言の差し替えを空にする',
    '  set-unit --session <id> --key <key> --state <pending|started|mr-created|done> [--mr <text>]  作業の単位の状態を更新する',
    '  interrupt --session <id> [--note <t>] [--all]    中断を記録し、このセッションの ark serve・wait-comments を停止（--all: 全セッション・全 hub を停止）',
    '  resume --session <id>                            中断状態を解除（再開時に実行）',
    '  add-tab --session <id> --id <tabId> --title <t>',
    '          --type ark-doc|ark-diff|static',
    '          [--project-dir <dir>] [--doc-id <id>]    (ark-doc / ark-diff 用)',
    '          [--path <dir>] [--entry <file>]          (static 用)',
    '          [--approval-label <text>]                承認ボタンを付ける',
    '  remove-tab --session <id> --id <tabId>',
    '  hide-tab --session <id> --id <tabId>               タブを非表示にする（ブラウザの右クリックと同じ）',
    '  show-tab --session <id> --id <tabId>               非表示を解除する',
    '  approve --session <id> --tab <tabId> [--note <t>]  CLI から承認（主にテスト用）',
    '  approve-status --session <id> [--tab <tabId>]',
    '  wait-approval --session <id> --tab <tabId> [--timeout <sec>]  旧方式の承認待ち（互換用。承認は ark の wait-comments に【承認】コメントで届く）',
    '  url [--session <id>]                             ブラウザで開く URL を出力',
    '  status [--session <id>] [--events <n>]           サーバ情報とセッション一覧 / セッション詳細（現況サマリ）',
    '  stop                                             サーバ停止',
  ].join('\n');
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

// 繰り返し指定できるオプション（set-waiting の --item）の値を順に集める。
// parseArgs は同じキーを最後の値で上書きするため、argv から直接拾う
function repeatedValues(argv, flag) {
  const values = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== flag) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) fail(`${flag} requires a value`);
    values.push(next);
    i += 1;
  }
  return values;
}

// --item の値。「<tabId>::<文>」の形で先頭がタブ id として妥当なら関係するタブ付き、それ以外は文だけ
const ITEM_TAB_SEP = '::';
function parseWaitingItem(value) {
  const idx = value.indexOf(ITEM_TAB_SEP);
  if (idx > 0) {
    const tabId = value.slice(0, idx);
    try {
      store.validateTabId(tabId);
      return { tabId, text: value.slice(idx + ITEM_TAB_SEP.length) };
    } catch {
      /* タブ id の形でなければ文の一部の「::」 */
    }
  }
  return { text: value };
}

// --unit の値「<key>:<label>」。key は英数と ._- なので最初の「:」で分ける（label 側の「:」はそのまま）
function parseUnit(value) {
  const idx = value.indexOf(':');
  if (idx <= 0) fail(`--unit must be "<key>:<label>": ${JSON.stringify(value)}`);
  return { key: value.slice(0, idx), label: value.slice(idx + 1) };
}

function out(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(message) {
  process.stdout.write(`${JSON.stringify({ status: 'error', error: message })}\n`);
  process.exit(1);
}

function require_(args, keys) {
  for (const key of keys) {
    if (!args[key] || args[key] === true) fail(`--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} is required`);
  }
}

// --skill と --skill-path は対で指定する。パスは存在を確かめ、絶対パスで持つ
// （フックや別ディレクトリのエージェントがそのまま Read できるように）
function skillArg(args) {
  const hasName = typeof args.skill === 'string';
  const hasPath = typeof args.skillPath === 'string';
  if (!hasName && !hasPath) return undefined;
  if (!hasName || !hasPath) fail('--skill and --skill-path must be given together');
  const path = require('path');
  const fs = require('fs');
  const abs = path.resolve(args.skillPath.replace(/^~(?=$|\/)/, require('os').homedir()));
  if (!fs.existsSync(abs)) fail(`skill path not found: ${abs}`);
  return { name: args.skill, path: abs };
}

function hubUrl(sessionId) {
  const info = store.loadServerInfo();
  if (!info) return null;
  return sessionId ? `http://localhost:${info.port}/s/${encodeURIComponent(sessionId)}` : `http://localhost:${info.port}/`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  switch (cmd) {
    case 'serve': {
      const { startServer } = require('../lib/server');
      const port = args.port ? Number(args.port) : undefined;
      const { port: actual } = await startServer(port);
      // serve だけは常駐するため、起動情報を 1 行出してそのまま待つ
      out({ status: 'serving', port: actual, url: `http://localhost:${actual}/`, pid: process.pid });
      break;
    }

    case 'start': {
      require_(args, ['session']);
      const phases =
        typeof args.phases === 'string'
          ? args.phases.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
      const skill = skillArg(args);
      const { session, created } = store.createSession(args.session, args.title, phases, skill);
      out({
        status: created ? 'created' : 'exists',
        session,
        url: hubUrl(session.id),
        hint: hubUrl(session.id) ? undefined : 'hub server is not running. Start it with `review-hub serve` (background).',
      });
      break;
    }

    case 'add-tab': {
      require_(args, ['session', 'id', 'type']);
      store.requireSession(args.session);
      const { tab, updated } = store.addTab(args.session, {
        id: args.id,
        title: args.title,
        type: args.type,
        projectDir: args.projectDir,
        docId: args.docId,
        path: args.path,
        entry: args.entry,
        approvalLabel: args.approvalLabel,
      });
      out({ status: updated ? 'updated' : 'added', tab, url: hubUrl(args.session) });
      break;
    }

    case 'remove-tab': {
      require_(args, ['session', 'id']);
      const { removed } = store.removeTab(args.session, args.id);
      out({ status: removed ? 'removed' : 'not-found', tabId: args.id });
      break;
    }

    case 'hide-tab':
    case 'show-tab': {
      require_(args, ['session', 'id']);
      store.requireSession(args.session);
      const { tab, changed } = store.setTabHidden(args.session, args.id, cmd === 'hide-tab', 'cli');
      out({ status: changed ? 'ok' : 'unchanged', tab });
      break;
    }

    case 'approve': {
      require_(args, ['session', 'tab']);
      const { tab } = store.approveTab(args.session, args.tab, args.note, 'cli');
      out({ status: 'approved', tab });
      break;
    }

    case 'set-status': {
      require_(args, ['session']);
      if (typeof args.phase !== 'string' && typeof args.note !== 'string') {
        fail('--phase or --note is required');
      }
      store.requireSession(args.session);
      const { status } = store.setStatus(args.session, {
        phase: typeof args.phase === 'string' ? args.phase : undefined,
        note: typeof args.note === 'string' ? args.note : undefined,
      });
      out({ status: 'ok', current: status });
      break;
    }

    case 'set-skill': {
      require_(args, ['session']);
      store.requireSession(args.session);
      if (args.clear === true) {
        out({ status: 'ok', ...store.setSkill(args.session, null) });
        break;
      }
      const skill = skillArg(args);
      if (!skill) fail('--skill and --skill-path are required (or --clear)');
      out({ status: 'ok', ...store.setSkill(args.session, skill) });
      break;
    }

    case 'set-waiting': {
      // 返事待ち一覧を丸ごと置き換える。空にするのは --clear の明示だけ
      // （項目なしの呼び出しを空扱いにすると、引数の組み立て漏れで一覧が黙って消えるため）
      require_(args, ['session']);
      const values = repeatedValues(rest, '--item');
      if (args.clear && values.length > 0) fail('--clear and --item cannot be used together');
      if (!args.clear && values.length === 0) fail('--item or --clear is required');
      store.requireSession(args.session);
      const { waiting } = store.setWaiting(args.session, values.map(parseWaitingItem));
      out({ status: 'ok', waiting });
      break;
    }

    case 'set-units': {
      // 作業の単位の一覧を丸ごと置き換える。空にするのは set-waiting と同じく --clear の明示だけ
      require_(args, ['session']);
      const values = repeatedValues(rest, '--unit');
      if (args.clear && values.length > 0) fail('--clear and --unit cannot be used together');
      if (!args.clear && values.length === 0) fail('--unit or --clear is required');
      if (args.planTab === true) fail('--plan-tab requires a value');
      if (args.clear && args.planTab !== undefined) fail('--clear and --plan-tab cannot be used together');
      const displayFlags = { unitsTitle: 'title', startButton: 'startButton', startMessage: 'startMessage' };
      const display = {};
      for (const [flag, key] of Object.entries(displayFlags)) {
        if (args[flag] === true) fail(`--${flag.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} requires a value`);
        if (args.clear && args[flag] !== undefined) fail(`--clear cannot be used with display options`);
        display[key] = args.clear ? null : args[flag];
      }
      store.requireSession(args.session);
      // --plan-tab・見出しと文言の差し替えは、省略時は前回の値を引き継ぐ（--clear は消す）
      const { units, planTab, display: unitsDisplay } = store.setUnits(
        args.session,
        values.map(parseUnit),
        args.clear ? null : args.planTab,
        display
      );
      // 計画タブが無いと【開始】コメントが docspace の全体コメントになり、hub の画面で見えにくい
      const warning =
        !args.clear && !store.unitsPlanTabOf(store.requireSession(args.session))
          ? '--plan-tab の計画タブが無い（未指定・削除済み）ため、開始ボタンの【開始】コメントは docspace の全体コメントになり hub の画面で見えにくくなります。計画タブ（例: add-tab --id plan で登録した ark-doc タブ）を --plan-tab で指定してください'
          : undefined;
      if (warning) process.stderr.write(`warning: ${warning}\n`);
      out({ status: 'ok', units, planTab, display: unitsDisplay, warning });
      break;
    }

    case 'set-unit': {
      require_(args, ['session', 'key', 'state']);
      store.requireSession(args.session);
      const { unit } = store.setUnitState(args.session, args.key, {
        state: args.state,
        mr: typeof args.mr === 'string' ? args.mr : undefined,
      });
      out({ status: 'ok', unit });
      break;
    }

    case 'interrupt': {
      // 中断（ブラウザの中断ボタンと同じ）: このセッションの ark serve と wait-comments を止める。
      // 稼働中の他セッションが使うスコープは残し、hub は稼働中の他セッションが無いときだけ止める
      // （CLI はどの hub がこのセッションを表示しているか分からないため、残すときは全 hub を残す）。
      // --all はサインアウト前の全停止: 全セッションに中断を記録し、全 ark と同じホストの全 hub を止める
      require_(args, ['session']);
      store.requireSession(args.session);
      const note = typeof args.note === 'string' ? args.note : undefined;
      const { interrupted } = store.interruptSession(args.session, note, 'cli');
      const all = Boolean(args.all);
      if (all) {
        for (const s of store.listSessions()) {
          if (s.id !== args.session && !s.interrupted) store.interruptSession(s.id, `全停止（${args.session} から --all）`, 'cli');
        }
      }
      const arkLib = require('../lib/ark');
      const session = store.requireSession(args.session);
      const { dirs, otherActive } = await arkLib.planInterrupt(session, store.listSessions(), all);
      const { servers: stoppedArks, waiters: stoppedWaiters } = await arkLib.stopArks(dirs);
      const stopped = stoppedArks.filter((r) => r.stopped);
      if (stopped.length > 0) {
        store.appendEvent(args.session, 'arks-stopped', {
          servers: stopped.map((r) => ({ projectDir: r.projectDir, pid: r.pid })),
        });
      }
      if (stoppedWaiters.length > 0) store.appendEvent(args.session, 'waiters-stopped', { waiters: stoppedWaiters });
      const stoppedHubs = [];
      if (all || otherActive.length === 0) {
        for (const pid of arkLib.hubPids()) {
          try {
            process.kill(pid, 'SIGTERM');
            stoppedHubs.push(pid);
          } catch {
            /* 既に終了 */
          }
        }
        if (stoppedHubs.length > 0) store.appendEvent(args.session, 'hub-stopped', { pids: stoppedHubs });
        else store.removeServerInfo(); // 動いている hub が無いのに残っている server.json は残骸
      }
      out({ status: 'interrupted', interrupted, all, otherActive, stoppedArks, stoppedWaiters, stoppedHubs });
      break;
    }

    case 'resume': {
      require_(args, ['session']);
      store.requireSession(args.session);
      const resumed = store.resumeSession(args.session);
      const { skill } = store.requireSession(args.session);
      out({ status: 'resumed', ...resumed, skill: skill || null });
      break;
    }

    case 'approve-status': {
      require_(args, ['session']);
      const session = store.requireSession(args.session);
      const tabs = session.tabs
        .filter((t) => t.approval)
        .filter((t) => !args.tab || t.id === args.tab)
        .map((t) => ({ id: t.id, title: t.title, label: t.approval.label, approvedAt: t.approval.approvedAt, note: t.approval.note }));
      out({ status: 'ok', tabs });
      break;
    }

    case 'wait-approval': {
      require_(args, ['session', 'tab']);
      store.requireSession(args.session);
      const timeoutSec = args.timeout !== undefined ? Number(args.timeout) : 0;
      const deadline = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : null;
      for (;;) {
        const session = store.requireSession(args.session);
        const tab = session.tabs.find((t) => t.id === args.tab);
        if (!tab) fail(`tab not found: ${args.tab}`);
        if (tab.approval && tab.approval.approvedAt) {
          out({ status: 'approved', tabId: tab.id, approvedAt: tab.approval.approvedAt, note: tab.approval.note });
          return;
        }
        // 中断ボタン（interrupt）で承認待ちを解く。承認済みが先に立つ
        if (session.interrupted) {
          out({ status: 'interrupted', tabId: args.tab, interruptedAt: session.interrupted.at, note: session.interrupted.note });
          return;
        }
        if (deadline && Date.now() >= deadline) {
          out({ status: 'timeout', tabId: args.tab });
          return;
        }
        await sleep(1000);
      }
    }

    case 'url': {
      const sessions = store.listSessions();
      const id = args.session || (sessions[0] && sessions[0].id);
      const url = hubUrl(id);
      if (!url) fail('hub server is not running. Start it with `review-hub serve`.');
      out({ status: 'ok', url });
      break;
    }

    case 'status': {
      // --session 付き: 再開時の現況把握用サマリ（フェーズ・承認・未解決コメント・直近イベント）
      if (args.session) {
        const session = store.requireSession(args.session);
        const arkLib = require('../lib/ark');
        const tabs = await Promise.all(
          session.tabs.map(async (t) => {
            const info = { id: t.id, title: t.title, type: t.type };
            if (t.hidden) info.hidden = true;
            if (t.type === 'ark-doc' || t.type === 'ark-diff') {
              const r = await arkLib.resolveArkTab(t);
              info.alive = r.alive;
              info.unresolved = r.unresolved; // 未解決スレッド数（エージェントの作業待ち）
              info.check = r.check; // 要確認スレッド数（ユーザーの確認待ち）
            }
            if (t.approval) {
              info.approval = { label: t.approval.label, approvedAt: t.approval.approvedAt, note: t.approval.note };
            }
            return info;
          })
        );
        out({
          status: 'ok',
          session: { id: session.id, title: session.title, createdAt: session.createdAt },
          skill: session.skill || null,
          skillReminder: session.skill
            ? `このセッションはスキル ${session.skill.name} を実行中。作業を続ける前に ${session.skill.path} を Read で読み直し、いまのフェーズの手順に従うこと`
            : undefined,
          phases: session.phases || [],
          current: session.status || null,
          waiting: session.waiting || { items: [], updatedAt: null },
          units: session.units || [],
          unitsPlanTab: session.unitsPlanTab || null,
          unitsDisplay: session.unitsDisplay || null,
          interrupted: session.interrupted || null,
          lastInterrupt: session.lastInterrupt || null,
          pendingApprovals: tabs.filter((t) => t.approval && !t.approval.approvedAt).map((t) => t.approval.label || t.id),
          unresolvedTotal: tabs.reduce((n, t) => n + (typeof t.unresolved === 'number' ? t.unresolved : 0), 0),
          checkTotal: tabs.reduce((n, t) => n + (typeof t.check === 'number' ? t.check : 0), 0),
          tabs,
          // wait-comments が必要なスコープ。allHidden のスコープは waiter 不要（Stop フックも咎めない）
          waiterScopes: store.waiterScopes(session),
          // エージェント対応中（seen・working）の件数と最長経過、未配達（open が 3 分超）の警告。中断中は null
          agentWatch: await require('../lib/agentWatch').sessionSummary(session, arkLib.fetchArkComments, store.waiterScopes),
          recentEvents: store.readEvents(args.session, args.events ? Number(args.events) : 10),
          url: hubUrl(session.id),
        });
        break;
      }
      const info = store.loadServerInfo();
      out({
        status: 'ok',
        server: info || null,
        sessions: store.listSessions().map((s) => ({
          id: s.id,
          title: s.title,
          createdAt: s.createdAt,
          phase: s.status ? s.status.phase : undefined,
          interrupted: s.interrupted ? s.interrupted.at : undefined,
          tabs: s.tabs.map((t) => ({ id: t.id, type: t.type, approvedAt: t.approval ? t.approval.approvedAt : undefined })),
        })),
      });
      break;
    }

    case 'stop': {
      const info = store.loadServerInfo();
      if (!info) {
        out({ status: 'not-running' });
        return;
      }
      try {
        process.kill(info.pid, 'SIGTERM');
        out({ status: 'stopped', pid: info.pid });
      } catch {
        store.removeServerInfo();
        out({ status: 'stale', note: 'server.json was stale and has been removed' });
      }
      break;
    }

    default:
      process.stderr.write(`${usage()}\n`);
      process.exit(cmd ? 1 : 0);
  }
}

main().catch((err) => fail(err.message));
