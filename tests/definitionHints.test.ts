import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  definitionHint,
  moduleHintScore,
  parsePythonImports,
  parseRustUses,
  parseTsImports,
} from '../src/definitionHints';

/* ---------- Rust ---------- */

test('parseRustUses はネストした {}・self・as・pub use を名前ごとのフルパスにする', () => {
  const uses = parseRustUses(
    [
      'use std::sync::Arc;',
      'use orders_ctx::domain::services::order::{self as order_service, OrdersFinder};',
      'pub use crate::dto::{',
      '    Config, // コメントは無視する',
      '    nested::{Inner, Other as Renamed},',
      '};',
      'use super::*;',
    ].join('\n')
  );
  assert.deepEqual(uses.get('Arc'), ['std', 'sync', 'Arc']);
  assert.deepEqual(uses.get('order_service'), ['orders_ctx', 'domain', 'services', 'order']);
  assert.deepEqual(uses.get('OrdersFinder'), ['orders_ctx', 'domain', 'services', 'order', 'OrdersFinder']);
  assert.deepEqual(uses.get('Config'), ['crate', 'dto', 'Config']);
  assert.deepEqual(uses.get('Inner'), ['crate', 'dto', 'nested', 'Inner']);
  assert.deepEqual(uses.get('Renamed'), ['crate', 'dto', 'nested', 'Other']);
  assert.equal(uses.has('super'), false);
});

test('Rust: 別クレートのトレイトは use 文のクレートとモジュールに一致する候補が上になる', () => {
  const from = 'apps/batch/src/usecase.rs';
  const source = 'use orders_ctx::domain::services::order::{self as order_service, OrdersFinder};\n';
  const hint = definitionHint('rust', from, source, 'OrdersFinder', []);
  assert.deepEqual(hint, ['orders_ctx', 'src', 'domain', 'services', 'order']);
  const own = moduleHintScore(hint!, 'contexts/orders-ctx/src/domain/services/order/finder.rs');
  const other = moduleHintScore(hint!, 'services/reports-api/src/endpoints/orders/finder.rs');
  // orders / ctx / src / domain / services / order の 6 単語が続けて一致する
  assert.equal(own, 6);
  assert.ok(own > other);

  // クレート名 core_utils と 2 段のディレクトリ core/utils も一致させる。
  const utils = definitionHint('rust', from, 'use core_utils::clamp;', 'clamp', [])!;
  assert.ok(
    moduleHintScore(utils, 'core/utils/src/lib.rs') > moduleHintScore(utils, 'tools/tests/core_utils.rs')
  );

  // 別名の修飾（order_service::Range）も use 文で解決する。
  assert.deepEqual(definitionHint('rust', from, source, 'Range', ['order_service']), [
    'orders_ctx', 'src', 'domain', 'services', 'order',
  ]);
});

test('Rust: crate:: / self / super と、型名の修飾（User::new）を解決する', () => {
  const from = 'crates/app/src/api/handler.rs';
  const source = 'use crate::domain::user::User;\nuse super::helpers;\n';
  // User::new → User の use 先のモジュール（型名の User は落とす）
  assert.deepEqual(definitionHint('rust', from, source, 'new', ['User']), [
    'crates', 'app', 'src', 'domain', 'user',
  ]);
  // handler.rs の super は api モジュール
  assert.deepEqual(definitionHint('rust', from, source, 'format', ['helpers']), [
    'crates', 'app', 'src', 'api', 'helpers',
  ]);
  assert.deepEqual(definitionHint('rust', from, source, 'x', ['self', 'inner']), [
    'crates', 'app', 'src', 'api', 'handler', 'inner',
  ]);
  // 手がかりが無い名前・std は null（並べ替えに使わない）
  assert.equal(definitionHint('rust', from, source, 'unknown', []), null);
  assert.equal(definitionHint('rust', from, 'use std::fmt::Display;', 'Display', []), null);
});

/* ---------- TypeScript ---------- */

test('parseTsImports は default・{ a as b, type c }・* as ns を扱う', () => {
  const imports = parseTsImports(
    [
      "import React, { useState as useS, type FC } from 'react'",
      "import * as api from '@/shared/api'",
      'import {',
      '  STATUS,',
      '  STATUS_LABEL,',
      "} from '@utils/constants/status'",
      "import type { Props } from './types'",
    ].join('\n')
  );
  assert.equal(imports.get('React'), 'react');
  assert.equal(imports.get('useS'), 'react');
  assert.equal(imports.get('FC'), 'react');
  assert.equal(imports.get('api'), '@/shared/api');
  assert.equal(imports.get('STATUS_LABEL'), '@utils/constants/status');
  assert.equal(imports.get('Props'), './types');
});

test('TypeScript: 相対パスと別名（@/・@utils/）の import から行き先を割り出す', () => {
  const from = 'apps/web/src/pages/list/model.ts';
  const source = [
    "import { STATUS_LABEL } from '@utils/constants/status'",
    "import { Props } from '../ui/types'",
    "import * as api from '@/shared/api'",
  ].join('\n');
  const label = definitionHint('typescript', from, source, 'STATUS_LABEL', []);
  assert.deepEqual(label, ['utils', 'constants', 'status']);
  // 間に src/ が挟まっても、constants/status の 2 つが続けて一致する。
  assert.equal(moduleHintScore(label!, 'packages/utils/src/constants/status.ts'), 2);
  assert.equal(moduleHintScore(label!, 'apps/web/src/constants/other.ts'), 1);

  assert.deepEqual(definitionHint('typescript', from, source, 'Props', []), [
    'apps', 'web', 'src', 'pages', 'ui', 'types',
  ]);
  assert.deepEqual(definitionHint('typescript', from, source, 'getUser', ['api']), ['shared', 'api']);
});

/* ---------- Python ---------- */

test('parsePythonImports は from … import（括弧・as・相対）と import a.b as c を扱う', () => {
  const imports = parsePythonImports(
    'pkg/app/services/user.py',
    [
      'from app.models.user import User, Role as R',
      'from . import helpers',
      'from ..models import (',
      '    Order,  # 注文',
      '    Item,',
      ')',
      'import app.db.session as db',
      'import os.path',
    ].join('\n')
  );
  assert.deepEqual(imports.get('User'), ['app', 'models', 'user', 'User']);
  assert.deepEqual(imports.get('R'), ['app', 'models', 'user', 'Role']);
  assert.deepEqual(imports.get('helpers'), ['pkg', 'app', 'services', 'helpers']);
  assert.deepEqual(imports.get('Order'), ['pkg', 'app', 'models', 'Order']);
  assert.deepEqual(imports.get('Item'), ['pkg', 'app', 'models', 'Item']);
  assert.deepEqual(imports.get('db'), ['app', 'db', 'session']);
  assert.deepEqual(imports.get('os'), ['os']);
});

test('Python: from import と修飾（db.get_session・User.create）から行き先を割り出す', () => {
  const from = 'src/app/services/user.py';
  const source = 'from app.models.user import User\nimport app.db.session as db\n';
  const hint = definitionHint('python', from, source, 'User', []);
  assert.deepEqual(hint, ['app', 'models', 'user']);
  assert.equal(moduleHintScore(hint!, 'src/app/models/user.py'), 3);
  assert.deepEqual(definitionHint('python', from, source, 'get_session', ['db']), ['app', 'db', 'session']);
  assert.deepEqual(definitionHint('python', from, source, 'create', ['User']), ['app', 'models', 'user']);
  assert.equal(definitionHint('python', from, source, 'local_func', []), null);
});
