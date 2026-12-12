// 一般生フォロー（試作）タブ用 Apps Script：予約システムからの書き込み口。
// 設置: スプレッドシートの「拡張機能 → Apps Script」に全文を貼り付け、
//   プロジェクトの設定 → スクリプト プロパティに SHEET_SECRET（合言葉）を登録し、
//   「デプロイ → 新しいデプロイ → ウェブアプリ（実行ユーザー: 自分 / アクセス: 全員）」で公開する。
// 確認: エディタで checkSetup（見出しの対応と数式列）→ runSelfTest（複製タブで動作確認）を実行する。
// 方針: 列は見出しで探す。書くのは HEADERS の列だけ。数式セル・ARRAYFORMULA の列には書かない。
//   電話番号・メールアドレス・相談内容は受け取らない（ログにも出さない）。

const SHEET_NAME = '一般生フォロー｜試作';
// 見出しの候補（空白・全半角は無視。先頭一致も可）
const HEADERS = {
  name: ['氏名', '生徒氏名', '生徒名', '名前'],
  grade: ['学年'],
  school: ['学校', '学校名', '高校', '在籍校'],
  attr: ['属性'],
  applied: ['申込日'],
  test: ['学力診断テスト実施日'],
  interview: ['三者面談実施日'],
};
const REQUIRED = ['name', 'test', 'interview'];
// 申込種別 → 「属性」。無い種別は空欄のまま（季節が変わったらここを書き換える）
const ATTR = { '特別招待講習': '冬季招待', '資料請求': '資料請求', '1日体験': '1日体験' };
const STATE_PREFIX = 's:'; // スクリプト プロパティ: 生徒キー → 自動で書いた値 {test, interview}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (_) { return out_({ ok: false, error: 'bad_request' }); }
  const secret = PropertiesService.getScriptProperties().getProperty('SHEET_SECRET');
  if (!secret || req.secret !== secret) return out_({ ok: false, error: 'unauthorized' });
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
    if (!sh) return out_({ ok: false, error: 'sheet_not_found' });
    return out_({ ok: true, result: handle_(sh, req, propsStore_(STATE_PREFIX)) });
  } catch (err) {
    return out_({ ok: false, error: String((err && err.message) || err) });
  } finally {
    lock.releaseLock();
  }
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function propsStore_(prefix) {
  const p = PropertiesService.getScriptProperties();
  return {
    get: (k) => { const v = p.getProperty(prefix + k); return v ? JSON.parse(v) : null; },
    set: (k, v) => p.setProperty(prefix + k, JSON.stringify(v)),
  };
}

function handle_(sh, req, store) {
  const table = readTable_(sh);
  if (table.error) return { status: 'error', writes: [], review: [table.error], info: [] };
  let plan;
  if (req.action === 'append') plan = planAppend_(table, req.students || []);
  else if (req.action === 'schedule') plan = planSchedule_(table, req, store.get(req.key));
  else return { status: 'error', writes: [], review: ['unknown_action'], info: [] };
  if (!req.dryRun) {
    plan.writes.forEach((w) => sh.getRange(w.row, w.col).setValue(w.value));
    if (plan.newState) store.set(req.key, plan.newState);
  }
  return {
    status: plan.status,
    dryRun: !!req.dryRun,
    writes: plan.writes.map((w) => ({ row: w.row, header: w.header, value: w.value })),
    review: plan.review,
    info: plan.info,
  };
}

function readTable_(sh) {
  const lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return { error: '試作タブが空です' };
  const range = sh.getRange(1, 1, lastRow, lastCol);
  return buildTable_(range.getDisplayValues(), range.getFormulas());
}

// ---- ここから下はシートに触れない処理（テストで直接検証する） ----

function norm_(s) { return String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '').toLowerCase(); }
function normSchool_(s) {
  return norm_(s).replace(/(県立|市立|都立|府立|私立|国立)/g, '').replace(/高等学校$/, '高校').replace(/中学校$/, '中学');
}
function gradeDigits_(s) { const m = norm_(s).match(/\d+/); return m ? m[0] : norm_(s); }
function schoolOk_(a, b) { const x = normSchool_(a), y = normSchool_(b); return !x || !y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0; }
function gradeOk_(a, b) { return !norm_(a) || !norm_(b) || gradeDigits_(a) === gradeDigits_(b); }

// 見出し行（1〜10行目で「学力診断テスト実施日」がある行）と列を特定し、データ行を読む
function buildTable_(values, formulas) {
  let h = -1;
  for (let r = 0; r < Math.min(10, values.length) && h < 0; r++) {
    if (values[r].some((c) => norm_(c).indexOf(norm_(HEADERS.test[0])) === 0)) h = r;
  }
  if (h < 0) return { error: '見出し「学力診断テスト実施日」が見つかりません' };
  const cols = {}, headerText = {};
  Object.keys(HEADERS).forEach((key) => {
    const cands = HEADERS[key].map(norm_);
    for (let c = 0; c < values[h].length; c++) {
      const t = norm_(values[h][c]);
      if (t && cands.some((x) => t === x || t.indexOf(x) === 0)) { cols[key] = c + 1; headerText[key] = values[h][c]; break; }
    }
  });
  const missing = REQUIRED.filter((k) => !cols[k]);
  if (missing.length) return { error: '見出しが見つかりません: ' + missing.map((k) => HEADERS[k][0]).join('、') };
  // 見出し行とその次の行に ARRAYFORMULA がある列は、列全体を数式として扱う
  const arrayCols = {};
  Object.keys(cols).forEach((k) => {
    for (let r = h; r <= h + 1 && r < formulas.length; r++) if (/arrayformula/i.test(formulas[r][cols[k] - 1] || '')) arrayCols[k] = true;
  });
  const keys = Object.keys(HEADERS);
  const rows = [];
  let lastDataRow = h + 1;
  for (let r = h + 1; r < values.length; r++) {
    const row = { row: r + 1, fx: {}, filled: {} };
    keys.forEach((k) => {
      const v = cols[k] ? String(values[r][cols[k] - 1]) : '';
      row[k] = v;
      row.fx[k] = !!(cols[k] && (formulas[r][cols[k] - 1] || arrayCols[k]));
      row.filled[k] = !!v.trim();
    });
    if (row.filled.name) lastDataRow = r + 1;
    rows.push(row);
  }
  return { headerRow: h + 1, cols: cols, headerText: headerText, arrayCols: arrayCols, rows: rows, lastDataRow: lastDataRow };
}

function who_(s) { return s.name + '（' + (s.school || '学校不明') + (s.grade || '') + '）'; }
function oneLine_(s) { return String(s).replace(/\n/g, '、'); }

function findRows_(table, s) {
  const n = norm_(s.name);
  if (!n) return { matches: [], sameName: [] };
  const sameName = table.rows.filter((r) => norm_(r.name) === n);
  return { matches: sameName.filter((r) => schoolOk_(r.school, s.school) && gradeOk_(r.grade, s.grade)), sameName: sameName };
}

// 申込の生徒を行として追加（同じ人がいれば何もしない）
function planAppend_(table, students) {
  const writes = [], review = [], info = [];
  let added = 0;
  students.forEach((s) => {
    if (!norm_(s.name)) { review.push('氏名が空の申込があり、シートに追加できませんでした'); return; }
    const f = findRows_(table, s);
    if (f.matches.length > 0) return;
    const row = table.lastDataRow + 1;
    const exist = table.rows.find((r) => r.row === row) || { fx: {}, filled: {} };
    if (exist.fx.name) { review.push(who_(s) + '：追加先（' + row + '行目）の氏名欄が数式のため追加していません'); return; }
    const cells = { name: s.name, grade: s.grade, school: s.school, attr: ATTR[s.rawTypeLabel] || '', applied: s.appliedAt || '' };
    Object.keys(cells).forEach((k) => {
      if (!cells[k] || !table.cols[k]) return;
      if (exist.fx[k] || exist.filled[k]) { info.push(who_(s) + '：' + row + '行目「' + table.headerText[k] + '」は数式または入力済みのため書いていません'); return; }
      writes.push({ row: row, col: table.cols[k], header: table.headerText[k], value: cells[k] });
    });
    if (f.sameName.length) info.push(who_(s) + '：同じ氏名の行（' + f.sameName.map((r) => r.row + '行目').join('、') + '）がありますが、学校・学年が違うため別の人として追加しました');
    table.rows.push({ row: row, name: s.name, school: s.school, grade: s.grade, test: '', interview: '', fx: {}, filled: { name: true } });
    table.lastDataRow = row;
    added++;
  });
  return { status: added ? 'added' : 'unchanged', writes: writes, review: review, info: info };
}

// 有効な予約の日時をその人の行に書く（手入力があっても上書き）。
// 取消で空になった欄は、前回自動で書いた値のままのときだけ消す。
function planSchedule_(table, req, prev) {
  const writes = [], review = [], info = [];
  // 確定した予約がなく、以前に自動で書いたこともない（希望日だけ等）→ 何もしない
  if (!req.test && !req.interview && !(prev && (prev.test || prev.interview))) return { status: 'unchanged', writes: writes, review: review, info: info };
  const f = findRows_(table, req);
  if (f.matches.length !== 1) {
    const detail = (req.test ? '　学力診断テスト：' + oneLine_(req.test) : '') + (req.interview ? '　三者面談：' + req.interview : '');
    review.push(f.matches.length === 0
      ? who_(req) + '：管理表に該当する行がないため書き込んでいません' + (f.sameName.length ? '（同じ氏名の行はあるが学校・学年が違う）' : '') + detail
      : who_(req) + '：該当する行が複数（' + f.matches.map((r) => r.row + '行目').join('、') + '）あり、1人に特定できないため書き込んでいません' + detail);
    return { status: f.matches.length === 0 ? 'not_found' : 'ambiguous', writes: writes, review: review, info: info };
  }
  const r = f.matches[0];
  const same = (a, b) => norm_(a) === norm_(b);
  const state = { test: (prev && prev.test) || '', interview: (prev && prev.interview) || '' };
  ['test', 'interview'].forEach((k) => {
    const want = String(req[k] || ''), cur = r[k], header = table.headerText[k];
    if (want) {
      if (same(cur, want)) { state[k] = want; return; }
      if (r.fx[k]) { review.push(who_(req) + '：' + r.row + '行目「' + header + '」が数式のため書き込んでいません（予約：' + oneLine_(want) + '）'); return; }
      if (cur && !same(cur, state[k])) info.push(who_(req) + '：' + r.row + '行目「' + header + '」の手入力（' + oneLine_(cur) + '）を予約日時で上書きしました');
      writes.push({ row: r.row, col: table.cols[k], header: header, value: want });
      state[k] = want;
    } else if (state[k]) {
      if (!cur) { state[k] = ''; return; }
      if (same(cur, state[k]) && !r.fx[k]) {
        writes.push({ row: r.row, col: table.cols[k], header: header, value: '' });
        state[k] = '';
      } else {
        review.push(who_(req) + '：予約が取り消されましたが、' + r.row + '行目「' + header + '」が手で変更されているため消していません');
      }
    }
  });
  return { status: writes.length ? 'written' : 'unchanged', writes: writes, review: review, info: info, newState: state };
}

// ---- 確認用（エディタから実行） ----

// 見出しの対応・数式のある列を表示する（生徒の情報は表示しない）
function checkSetup() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sh) { Logger.log('タブ「' + SHEET_NAME + '」がありません'); return; }
  const t = readTable_(sh);
  if (t.error) { Logger.log(t.error); return; }
  Logger.log('見出し行: ' + t.headerRow + ' / 氏名がある最終行: ' + t.lastDataRow + '（次の申込はその下の行に入ります）');
  Object.keys(HEADERS).forEach((k) => {
    const c = t.cols[k];
    const fxRows = c ? t.rows.filter((r) => r.fx[k]).length : 0;
    Logger.log(HEADERS[k][0] + ' → ' + (c ? colName_(c) + '列「' + t.headerText[k] + '」' + (t.arrayCols[k] ? '（ARRAYFORMULA列：書かない）' : '') + (fxRows ? '（数式セル ' + fxRows + ' 行：そのセルには書かない）' : '') : '見つからない'));
  });
}

function colName_(c) { let s = ''; while (c > 0) { s = String.fromCharCode(65 + ((c - 1) % 26)) + s; c = Math.floor((c - 1) / 26); } return s; }

// 試作タブの複製（_連携テスト）で、確定・希望のみ・重複・変更・取消・本人不明を試す。
// 元のタブ（値と数式）と他のタブ（値）が変わらないことを確かめ、最後に複製を削除する。
function runSelfTest() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const TMP = '_連携テスト';
  const snap = () => ss.getSheets().filter((s) => s.getName() !== TMP).map((s) => {
    const r = s.getDataRange();
    return s.getName() + '\u0000' + JSON.stringify(r.getValues()) + (s.getName() === SHEET_NAME ? JSON.stringify(r.getFormulas()) : '');
  });
  const before = snap();
  const tmp = ss.getSheetByName(SHEET_NAME).copyTo(ss).setName(TMP);
  const mem = {};
  const store = { get: (k) => mem[k] || null, set: (k, v) => { mem[k] = v; } };
  const log = [];
  const run = (label, req) => log.push(label + ' → ' + JSON.stringify(handle_(tmp, req, store)));
  const a = { name: '連携テスト　太郎', school: 'テスト高校', grade: '高1', rawTypeLabel: '特別招待講習', appliedAt: '2026/12/12' };
  const b = { name: '連携テスト 花子', school: 'テスト高校', grade: '高2', rawTypeLabel: '資料請求', appliedAt: '2026/12/12' };
  const sch = (o) => Object.assign({ action: 'schedule', key: 'test-a', name: a.name, school: a.school, grade: a.grade, test: '', interview: '' }, o);
  try {
    run('1 申込（2人）', { action: 'append', students: [a, b] });
    run('2 同じ申込の再通知', { action: 'append', students: [a] });
    run('3 希望のみ（確定予約なし）', sch({}));
    run('4 確定（表記ゆれ：空白・高等学校・学年数字）', sch({ name: '連携テスト太郎', school: 'テスト高等学校', grade: '1', test: '12/20(日) 13:00', interview: '12/27(日) 15:00' }));
    run('5 同じ予約の再通知', sch({ test: '12/20(日) 13:00', interview: '12/27(日) 15:00' }));
    run('6 変更（三者）', sch({ test: '12/20(日) 13:00', interview: '12/28(月) 16:00' }));
    run('7 取消（三者）', sch({ test: '12/20(日) 13:00' }));
    run('8 本人不明', sch({ key: 'test-x', name: '存在しない　生徒', test: '12/20(日) 13:00' }));
    run('9 試行（dryRun）', sch({ key: 'test-b', name: b.name, school: b.school, grade: b.grade, test: '12/21(月) 17:00', dryRun: true }));
  } finally {
    ss.deleteSheet(tmp);
  }
  const after = snap();
  const changed = before.filter((x, i) => x !== after[i]).map((x) => x.split('\u0000')[0]);
  log.push(changed.length ? '⚠️ 変わったタブ: ' + changed.join('、') + '（NOW()等がある場合はそれが原因のことがあります）' : '元のタブ・他のタブに変化なし');
  log.forEach((l) => Logger.log(l));
}
