// 一般生フォロー（試作）タブ用 Apps Script：予約システムからの書き込み口。
// 設置: スプレッドシートの「拡張機能 → Apps Script」に全文を貼り付け、
//   プロジェクトの設定 → スクリプト プロパティに SHEET_SECRET（合言葉）を登録し、
//   「デプロイ → 新しいデプロイ → ウェブアプリ（実行ユーザー: 自分 / アクセス: 全員）」で公開する。
// 確認: エディタで checkSetup（見出しの対応と数式列）→ runSelfTest（複製タブで動作確認）を実行する。
// 方針: 列は見出しで探す。書くのは HEADERS の列だけ。数式セル・ARRAYFORMULA の列には書かない。
//   照合は「予約システムの生徒ID（行に見えない形＝開発者メタデータで紐づけ）」を優先し、なければ氏名・高校・学年。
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
const META_KEY = 'tk_student_id'; // 行に付ける開発者メタデータ（セルの値は変えない）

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
  const table = readTable_(sh, readIdRows_(sh));
  if (table.error) return { status: 'error', writes: [], review: [table.error], info: [], items: [{ outcome: 'review', reason: 'sheet_setup' }] };
  let plan;
  if (req.action === 'append') plan = planAppend_(table, req.students || []);
  else if (req.action === 'schedule') plan = planSchedule_(table, req, store.get(req.key));
  else return { status: 'error', writes: [], review: ['unknown_action'], info: [], items: [] };
  if (!req.dryRun) {
    plan.writes.forEach((w) => sh.getRange(w.row, w.col).setValue(w.value));
    (plan.links || []).forEach((l) => sh.getRange(l.row + ':' + l.row).addDeveloperMetadata(META_KEY, l.id, SpreadsheetApp.DeveloperMetadataVisibility.DOCUMENT));
    if (plan.newState) store.set(req.key, plan.newState);
  }
  return {
    status: plan.status,
    dryRun: !!req.dryRun,
    writes: plan.writes.map((w) => ({ row: w.row, header: w.header, value: w.value })),
    review: plan.review,
    info: plan.info,
    // 追跡用（個人情報なし）：生徒IDごとの結果・行番号・書いた列の見出し
    items: plan.items || [],
  };
}

function readTable_(sh, idRows) {
  const lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return { error: '試作タブが空です' };
  const range = sh.getRange(1, 1, lastRow, lastCol);
  return buildTable_(range.getDisplayValues(), range.getFormulas(), idRows);
}

// 生徒ID → 行番号の一覧（行の並べ替え・挿入でも行についていく）
function readIdRows_(sh) {
  const map = {};
  sh.createDeveloperMetadataFinder().withKey(META_KEY).find().forEach((m) => {
    const loc = m.getLocation();
    if (loc.getLocationType() !== SpreadsheetApp.DeveloperMetadataLocationType.ROW) return;
    (map[m.getValue()] = map[m.getValue()] || []).push(loc.getRow().getRow());
  });
  return map;
}

// ---- ここから下はシートに触れない処理（テストで直接検証する） ----

function norm_(s) { return String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '').toLowerCase(); }
// 「県立春日部高等学校」「春日部高校」「春日部高」「春日部」を同じ扱いにする（春日部東とは区別）
function normSchool_(s) {
  return norm_(s).replace(/^(埼玉)?(県立|市立|都立|府立|私立|国立)/, '').replace(/(高等学校|高校|高)$/, '').replace(/(中学校|中学)$/, '中');
}
function gradeDigits_(s) { const m = norm_(s).match(/\d+/); return m ? m[0] : norm_(s); }
// 氏名・高校・学年がすべて入っていて、すべて一致するときだけ同じ人とみなす（空欄は一致扱いにしない）
function schoolEq_(a, b) { const x = normSchool_(a), y = normSchool_(b); return !!x && !!y && x === y; }
function gradeEq_(a, b) { return !!norm_(a) && !!norm_(b) && gradeDigits_(a) === gradeDigits_(b); }

// 見出し行（1〜10行目で「学力診断テスト実施日」がある行）と列を特定し、データ行を読む
function buildTable_(values, formulas, idRows) {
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
  return { headerRow: h + 1, cols: cols, headerText: headerText, arrayCols: arrayCols, rows: rows, lastDataRow: lastDataRow, idRows: idRows || {} };
}

function who_(s) { return s.name + '（' + (s.school || '学校不明') + (s.grade || '') + '）'; }
function oneLine_(s) { return String(s).replace(/\n/g, '、'); }

// 生徒IDで紐づいた行（氏名が一致するもの）を優先。無ければ氏名・高校・学年がそろって一致する行を探す
function findRows_(table, s) {
  const n = norm_(s.name);
  if (!n) return { matches: [], sameName: [], byId: false };
  const sameName = table.rows.filter((r) => norm_(r.name) === n);
  const idRows = (s.studentId && table.idRows[s.studentId]) || [];
  const byId = sameName.filter((r) => idRows.indexOf(r.row) >= 0);
  if (byId.length === 1) return { matches: byId, sameName: sameName, byId: true };
  return { matches: sameName.filter((r) => schoolEq_(r.school, s.school) && gradeEq_(r.grade, s.grade)), sameName: sameName, byId: false };
}

// 1行に特定できたら、その行に生徒IDを紐づける（次回からIDで照合）
function link_(links, table, f, studentId) {
  if (!studentId || f.byId || f.matches.length !== 1) return;
  const row = f.matches[0].row;
  links.push({ row: row, id: studentId });
  (table.idRows[studentId] = table.idRows[studentId] || []).push(row);
}

// 申込の生徒を行として追加（同じ人がいれば何もしない＝再送で行を増やさない）
function planAppend_(table, students) {
  const writes = [], review = [], info = [], links = [], items = [];
  let added = 0;
  students.forEach((s) => {
    const item = { studentId: s.studentId || '', ingestId: s.ingestId || '' };
    items.push(item);
    if (!norm_(s.name)) { item.outcome = 'review'; item.reason = 'no_name'; review.push('氏名が空の申込があり、シートに追加できませんでした'); return; }
    const f = findRows_(table, s);
    if (f.matches.length === 1) { // 既にいる（自動で作った行・手入力の行とも）
      item.outcome = f.byId ? 'exists_by_id' : 'exists_matched'; item.row = f.matches[0].row;
      link_(links, table, f, s.studentId);
      return;
    }
    if (f.sameName.length) {
      item.outcome = 'review'; item.reason = f.matches.length > 1 ? 'ambiguous' : 'same_name_unresolved';
      review.push(who_(s) + '：同じ氏名の行（' + f.sameName.map((r) => r.row + '行目').join('、') + '）があり、氏名・高校・学年で1行に特定できないため、行を追加していません');
      return;
    }
    const row = table.lastDataRow + 1;
    const exist = table.rows.find((r) => r.row === row) || { fx: {}, filled: {} };
    if (exist.fx.name) { item.outcome = 'review'; item.reason = 'formula'; item.row = row; review.push(who_(s) + '：追加先（' + row + '行目）の氏名欄が数式のため追加していません'); return; }
    const cells = { name: s.name, grade: s.grade, school: s.school, attr: ATTR[s.rawTypeLabel] || '', applied: s.appliedAt || '' };
    item.columns = [];
    Object.keys(cells).forEach((k) => {
      if (!cells[k] || !table.cols[k]) return;
      if (exist.fx[k] || exist.filled[k]) { info.push(who_(s) + '：' + row + '行目「' + table.headerText[k] + '」は数式または入力済みのため書いていません'); return; }
      writes.push({ row: row, col: table.cols[k], header: table.headerText[k], value: cells[k] });
      item.columns.push(table.headerText[k]);
    });
    item.outcome = 'added'; item.row = row;
    table.rows.push({ row: row, name: s.name, school: s.school, grade: s.grade, test: '', interview: '', fx: {}, filled: { name: true } });
    table.lastDataRow = row;
    link_(links, table, { matches: [{ row: row }], byId: false }, s.studentId);
    added++;
  });
  return { status: added ? 'added' : 'unchanged', writes: writes, review: review, info: info, links: links, items: items };
}

// 確定した予約の日時をその人の行に書く。
// ・空欄なら書く。前回自動で書いた値のままなら新しい日時に更新する（日程変更）。
// ・手入力の日時と違う場合は上書きせず要確認。数式セルにも書かない。
// ・取消で空になった欄は、前回自動で書いた値のままのときだけ消す。
function planSchedule_(table, req, prev) {
  const writes = [], review = [], info = [];
  const item = { studentId: req.studentId || '' };
  const done = (status) => { if (!item.outcome) item.outcome = writes.length ? 'written' : 'unchanged'; return { status: status, writes: writes, review: review, info: info, items: [item] }; };
  // 確定した予約がなく、以前に自動で書いたこともない（希望日だけ等）→ 何もしない
  if (!req.test && !req.interview && !(prev && (prev.test || prev.interview))) { item.outcome = 'no_booking'; return done('unchanged'); }
  const f = findRows_(table, req);
  if (f.matches.length !== 1) {
    const detail = (req.test ? '　学力診断テスト：' + oneLine_(req.test) : '') + (req.interview ? '　三者面談：' + req.interview : '');
    item.outcome = 'review';
    item.reason = f.matches.length > 1 ? 'ambiguous' : f.sameName.length ? 'same_name_unresolved' : 'not_found';
    review.push(f.matches.length > 1
      ? who_(req) + '：該当する行が複数（' + f.matches.map((r) => r.row + '行目').join('、') + '）あり、1人に特定できないため書き込んでいません' + detail
      : who_(req) + '：氏名・高校・学年がそろって一致する行がないため書き込んでいません' + (f.sameName.length ? '（同じ氏名の行：' + f.sameName.map((r) => r.row + '行目').join('、') + '）' : '') + detail);
    return done(item.reason === 'ambiguous' ? 'ambiguous' : 'not_found');
  }
  const r = f.matches[0];
  item.row = r.row; item.matchedBy = f.byId ? 'id' : 'name_school_grade'; item.columns = []; item.reasons = [];
  const links = [];
  link_(links, table, f, req.studentId);
  const same = (a, b) => norm_(a) === norm_(b);
  const state = { test: (prev && prev.test) || '', interview: (prev && prev.interview) || '' };
  ['test', 'interview'].forEach((k) => {
    const want = String(req[k] || ''), cur = r[k], header = table.headerText[k];
    if (want) {
      if (same(cur, want)) { state[k] = want; return; }
      if (r.fx[k]) { item.reasons.push('formula'); review.push(who_(req) + '：' + r.row + '行目「' + header + '」が数式のため書き込んでいません（予約：' + oneLine_(want) + '）'); return; }
      if (cur && !(state[k] && same(cur, state[k]))) {
        item.reasons.push('manual_differs');
        review.push(who_(req) + '：' + r.row + '行目「' + header + '」の入力（' + oneLine_(cur) + '）と予約日時（' + oneLine_(want) + '）が違うため上書きしていません');
        return;
      }
      writes.push({ row: r.row, col: table.cols[k], header: header, value: want });
      item.columns.push(header);
      state[k] = want;
    } else if (state[k]) {
      if (!cur) { state[k] = ''; return; }
      if (same(cur, state[k]) && !r.fx[k]) {
        writes.push({ row: r.row, col: table.cols[k], header: header, value: '' });
        item.columns.push(header);
        state[k] = '';
      } else {
        item.reasons.push('cancel_manual_differs');
        review.push(who_(req) + '：予約が取り消されましたが、' + r.row + '行目「' + header + '」が手で変更されているため消していません');
      }
    }
  });
  if (item.reasons.length) { item.outcome = writes.length ? 'written_partial' : 'review'; item.reason = item.reasons.join(','); }
  delete item.reasons;
  const res = done(writes.length ? 'written' : 'unchanged');
  res.newState = state; res.links = links;
  return res;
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

// 試作タブの複製（_連携テスト）で「登録→1行／予約確定→同じ行に日程／再送→1行のまま」と、希望のみ・同姓同名・本人不明を試す。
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
  // 「連携テスト太郎」の行が何行あり、日程欄に何が入っているか（行は増えていないことの確認）
  const show = (label) => {
    const t = readTable_(tmp, readIdRows_(tmp));
    const rs = t.rows.filter((r) => norm_(r.name) === norm_('連携テスト太郎'));
    log.push('   ' + label + '：太郎の行 ' + rs.length + ' 行' + rs.map((r) => '（' + r.row + '行目 テスト=' + (oneLine_(r.test) || '空欄') + ' / 三者=' + (r.interview || '空欄') + '）').join(''));
  };
  const a = { studentId: 'test-mail-1', name: '連携テスト　太郎', school: 'テスト高校', grade: '高1', rawTypeLabel: '特別招待講習', appliedAt: '2026/12/12' };
  // 予約はフォーム経由で生徒IDが申込と違う想定（氏名・高校・学年の表記ゆれも入れる）
  const sch = (o) => Object.assign({ action: 'schedule', key: 'test-a', studentId: 'test-form-1', name: '連携テスト太郎', school: '県立テスト高等学校', grade: '1', test: '', interview: '' }, o);
  try {
    run('1 申込登録', { action: 'append', students: [a] }); show('登録直後');
    run('2 同じ申込の再通知', { action: 'append', students: [a] }); show('再通知後');
    run('3 希望のみ（確定予約なし）', sch({})); show('希望のみ');
    run('4 予約確定', sch({ test: '12/20(日) 13:00\n12/21(月) 17:00', interview: '12/27(日) 15:00' })); show('予約確定後');
    run('5 予約の再送', sch({ test: '12/20(日) 13:00\n12/21(月) 17:00', interview: '12/27(日) 15:00' })); show('再送後');
    run('6 申込の再送（IDで照合）', { action: 'append', students: [a] }); show('申込再送後');
    run('7 同姓同名（高校違い）の申込', { action: 'append', students: [{ studentId: 'test-mail-2', name: '連携テスト太郎', school: '別テスト高校', grade: '高1', rawTypeLabel: '特別招待講習', appliedAt: '2026/12/12' }] }); show('同姓同名の後');
    run('8 管理表にいない人の予約', sch({ key: 'test-x', studentId: 'test-x', name: '存在しない　生徒', test: '12/20(日) 13:00' }));
    run('9 日程変更（自動で書いた値なので更新）', sch({ test: '12/20(日) 13:00\n12/21(月) 17:00', interview: '12/28(月) 16:00' })); show('日程変更後');
    const t = readTable_(tmp, readIdRows_(tmp));
    const taro = t.rows.filter((r) => norm_(r.name) === norm_('連携テスト太郎'))[0];
    if (taro) tmp.getRange(taro.row, t.cols.interview).setValue('12/30 手入力');
    run('10 手入力と違う予約日時（上書きしない）', sch({ test: '12/20(日) 13:00\n12/21(月) 17:00', interview: '12/29(火) 16:00' })); show('手入力の後');
  } finally {
    ss.deleteSheet(tmp);
  }
  const after = snap();
  const changed = before.filter((x, i) => x !== after[i]).map((x) => x.split('\u0000')[0]);
  log.push(changed.length ? '⚠️ 変わったタブ: ' + changed.join('、') + '（NOW()等がある場合はそれが原因のことがあります）' : '元のタブ・他のタブに変化なし');
  log.forEach((l) => Logger.log(l));
}
