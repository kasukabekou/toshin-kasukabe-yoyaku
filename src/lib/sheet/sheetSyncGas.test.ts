import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// scripts/sheet-sync.gs の「シートに触れない処理」を直接読み込んで検証する（試作タブを模した表で）
const src = readFileSync(path.resolve(__dirname, "../../../scripts/sheet-sync.gs"), "utf-8");
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const gas = new Function(`${src}\nreturn { buildTable_, planAppend_, planSchedule_ };`)() as {
  buildTable_: (v: string[][], f: string[][], ids?: Record<string, number[]>) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
  planAppend_: (t: unknown, s: unknown[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
  planSchedule_: (t: unknown, req: object, prev: unknown) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
};

// 列の並びはわざと決め打ちと違う順にする（見出しで探せることの確認）
const HEAD = ["一般生管理", "区分", "生徒氏名", "学年", "学校", "属性", "申込日", "感度", "主担当", "学力診断テスト\n実施日", "三者面談実施日", "メモ・備考"];
function grid(rows: string[][], fx: Record<string, string> = {}) {
  const values = [["★集計", "=COUNTA(C3:C)"], HEAD, ...rows].map((r) => HEAD.map((_, i) => r[i] ?? ""));
  const formulas = values.map((r, ri) => r.map((_, ci) => fx[`${ri + 1},${ci + 1}`] ?? ""));
  formulas[0][1] = "=COUNTA(C3:C)";
  return { values, formulas };
}
function table(rows: string[][], fx: Record<string, string> = {}, ids: Record<string, number[]> = {}) {
  const g = grid(rows, fx);
  return gas.buildTable_(g.values, g.formulas, ids);
}
const taro = ["", "", "春日部 太郎", "高1", "県立春日部高等学校", "冬季招待", "2026/12/1", "A", "佐藤", "", "", "既存メモ"];
const req = (o: object = {}) => ({ name: "春日部　太郎", school: "春日部高校", grade: "1", test: "", interview: "", ...o });

describe("見出しで列を特定", () => {
  it("見出し行と列（改行入りの見出しも）を見つける", () => {
    const t = table([taro]);
    expect(t.headerRow).toBe(2);
    expect(t.cols).toMatchObject({ name: 3, grade: 4, school: 5, attr: 6, applied: 7, test: 10, interview: 11 });
    expect(t.lastDataRow).toBe(3);
  });
  it("必須の見出しが無ければエラー", () => {
    expect(gas.buildTable_([["氏名", "学力診断テスト実施日"]], [["", ""]]).error).toContain("三者面談実施日");
  });
});

describe("申込（行の追加）", () => {
  it("新しい人は最終行の次に、決められた列だけ書く", () => {
    const p = gas.planAppend_(table([taro]), [{ name: "越谷 花子", school: "越谷高校", grade: "高2", rawTypeLabel: "特別招待講習", appliedAt: "2026/12/12" }]);
    expect(p.writes.map((w: { row: number; col: number; value: string }) => [w.row, w.col, w.value])).toEqual([
      [4, 3, "越谷 花子"], [4, 4, "高2"], [4, 5, "越谷高校"], [4, 6, "冬季招待"], [4, 7, "2026/12/12"],
    ]);
  });
  it("同じ人（空白・全半角・高等学校・学年の表記ゆれ）は追加しない＝重複しない", () => {
    const p = gas.planAppend_(table([taro]), [{ name: "春日部　太郎", school: "春日部高校", grade: "1", rawTypeLabel: "資料請求", appliedAt: "" }]);
    expect(p.writes).toEqual([]);
  });
  it("同じ申込が1回の通知に2件あっても1行だけ", () => {
    const s = { name: "越谷 花子", school: "越谷高校", grade: "高2", rawTypeLabel: "", appliedAt: "" };
    const p = gas.planAppend_(table([taro]), [s, s]);
    expect(new Set(p.writes.map((w: { row: number }) => w.row))).toEqual(new Set([4]));
  });
  it("同姓同名（高校違い）は特定できないので追加せず要確認", () => {
    const p = gas.planAppend_(table([taro]), [{ name: "春日部 太郎", school: "春日部東高校", grade: "高1", rawTypeLabel: "", appliedAt: "" }]);
    expect(p.writes).toEqual([]);
    expect(p.review[0]).toContain("3行目");
  });
  it("手入力の既存行（学校の書き方違い）とも重複させず、生徒IDを紐づける", () => {
    const p = gas.planAppend_(table([taro]), [{ studentId: "stu_m1", name: "春日部太郎", school: "春日部高", grade: "高1", rawTypeLabel: "特別招待講習", appliedAt: "" }]);
    expect(p.writes).toEqual([]);
    expect(p.links).toEqual([{ row: 3, id: "stu_m1" }]);
  });
  it("追加先のセルに数式があれば書かない", () => {
    const p = gas.planAppend_(table([taro, ["", "", "", "", "", "", "=TODAY()"]], { "4,7": "=TODAY()" }), [{ name: "越谷 花子", school: "", grade: "", rawTypeLabel: "", appliedAt: "2026/12/12" }]);
    expect(p.writes.map((w: { col: number }) => w.col)).toEqual([3]);
    expect(p.info[0]).toContain("申込日");
  });
});

describe("予約（実施日の反映）", () => {
  it("確定：表記ゆれがあっても同じ人の行に、テストと三者を書く（他の列は触らない）", () => {
    const p = gas.planSchedule_(table([taro]), req({ test: "12/20(日) 13:00", interview: "12/27(日) 15:00" }), null);
    expect(p.status).toBe("written");
    expect(p.writes.map((w: { row: number; col: number }) => [w.row, w.col])).toEqual([[3, 10], [3, 11]]);
    expect(p.newState).toEqual({ test: "12/20(日) 13:00", interview: "12/27(日) 15:00" });
  });
  it("希望のみ（確定予約なし）は何も書かない・通知しない", () => {
    const p = gas.planSchedule_(table([taro]), req(), null);
    expect(p).toMatchObject({ status: "unchanged", writes: [], review: [] });
  });
  it("重複：同じ予約の再通知は書かない", () => {
    const row = [...taro]; row[9] = "12/20(日) 13:00"; row[10] = "12/27(日) 15:00";
    const p = gas.planSchedule_(table([row]), req({ test: "12/20(日) 13:00", interview: "12/27(日) 15:00" }), { test: "12/20(日) 13:00", interview: "12/27(日) 15:00" });
    expect(p).toMatchObject({ status: "unchanged", writes: [] });
  });
  it("変更：前回自動で書いた値なら新しい日時に更新する", () => {
    const row = [...taro]; row[10] = "12/27(日) 15:00";
    const p = gas.planSchedule_(table([row]), req({ interview: "12/28(月) 16:00" }), { test: "", interview: "12/27(日) 15:00" });
    expect(p.writes).toEqual([{ row: 3, col: 11, header: "三者面談実施日", value: "12/28(月) 16:00" }]);
    expect(p.items[0]).toMatchObject({ outcome: "written", row: 3, columns: ["三者面談実施日"] });
  });
  it("手入力の日程と予約日時が違えば上書きせず要確認（他の欄は書く）", () => {
    const row = [...taro]; row[10] = "12/26 手入力";
    const p = gas.planSchedule_(table([row]), req({ test: "12/20(日) 13:00", interview: "12/28(月) 16:00" }), null);
    expect(p.writes).toEqual([{ row: 3, col: 10, header: "学力診断テスト\n実施日", value: "12/20(日) 13:00" }]);
    expect(p.review[0]).toContain("上書きしていません");
    expect(p.items[0]).toMatchObject({ outcome: "written_partial", reason: "manual_differs" });
  });
  it("取消：自動で書いた値のままなら消す。手で変えられていたら消さずに要確認", () => {
    const row = [...taro]; row[10] = "12/27(日) 15:00";
    const prev = { test: "", interview: "12/27(日) 15:00" };
    expect(gas.planSchedule_(table([row]), req(), prev).writes).toEqual([{ row: 3, col: 11, header: "三者面談実施日", value: "" }]);
    row[10] = "12/29 電話で変更";
    const p = gas.planSchedule_(table([row]), req(), prev);
    expect(p.writes).toEqual([]);
    expect(p.review[0]).toContain("消していません");
  });
  it("本人不明・複数該当は書かずに要確認（日時を添える）", () => {
    const a = gas.planSchedule_(table([taro]), req({ name: "不明 次郎", test: "12/20(日) 13:00" }), null);
    expect(a).toMatchObject({ status: "not_found", writes: [] });
    expect(a.review[0]).toContain("12/20(日) 13:00");
    const twin = [...taro]; // 氏名・高校・学年がすべて同じ行が2つ
    expect(gas.planSchedule_(table([taro, twin]), req({ test: "12/20(日) 13:00" }), null)).toMatchObject({ status: "ambiguous", writes: [] });
  });
  it("書き込み先が数式なら上書きせず要確認", () => {
    const p = gas.planSchedule_(table([taro], { "3,10": "=X1" }), req({ test: "12/20(日) 13:00" }), null);
    expect(p.writes).toEqual([]);
    expect(p.review[0]).toContain("数式");
  });
  it("共通IDがなく、高校か学年が空欄の行とは一致させない（予約は書かず要確認）", () => {
    const blank = [...taro]; blank[4] = "";
    const p = gas.planSchedule_(table([blank]), req({ test: "12/20(日) 13:00" }), null);
    expect(p.writes).toEqual([]);
    expect(p.items[0]).toMatchObject({ outcome: "review", reason: "same_name_unresolved" });
  });
  it("ARRAYFORMULA の列には書かない", () => {
    const p = gas.planSchedule_(table([taro], { "2,11": "=ARRAYFORMULA(X)" }), req({ interview: "12/27(日) 15:00" }), null);
    expect(p.writes).toEqual([]);
  });
});

describe("通しの流れ（書き込みを模擬した表で）", () => {
  // planの writes / links を表に反映して、次の処理に渡す（Apps Script の handle_ と同じ順）
  function flow() {
    const g = grid([taro]);
    const ids: Record<string, number[]> = {};
    const state: Record<string, unknown> = {};
    const apply = (p: { writes: { row: number; col: number; value: string }[]; links?: { row: number; id: string }[]; newState?: unknown }, key?: string) => {
      for (const w of p.writes) {
        while (g.values.length < w.row) { g.values.push(HEAD.map(() => "")); g.formulas.push(HEAD.map(() => "")); }
        g.values[w.row - 1][w.col - 1] = w.value;
      }
      for (const l of p.links ?? []) (ids[l.id] ??= []).push(l.row);
      if (key && p.newState) state[key] = p.newState;
      return p;
    };
    const t = () => gas.buildTable_(g.values, g.formulas, ids);
    const rowsOf = (name: string) => g.values.filter((r) => r[2].replace(/\s/g, "") === name);
    return {
      append: (s: object) => apply(gas.planAppend_(t(), [s])),
      schedule: (r: { key: string } & Record<string, unknown>) => apply(gas.planSchedule_(t(), r, state[r.key] ?? null), r.key),
      rowsOf,
    };
  }
  const app = { studentId: "stu_mail_1", name: "越谷　花子", school: "越谷高校", grade: "高2", rawTypeLabel: "特別招待講習", appliedAt: "2026/12/12" };
  const booking = { key: "st:stu_app_9", studentId: "stu_app_9", name: "越谷花子", school: "県立越谷高等学校", grade: "2", test: "12/20(日) 13:00", interview: "12/27(日) 15:00" };

  it("登録直後に1行できる → 予約確定で同じ行に日程が入る → 再送でも1行のまま", () => {
    const f = flow();
    f.append(app);
    expect(f.rowsOf("越谷花子")).toHaveLength(1);
    const row = f.rowsOf("越谷花子")[0];
    expect([row[9], row[10]]).toEqual(["", ""]); // 予約前は日程が空欄
    expect([row[3], row[4], row[5], row[6]]).toEqual(["高2", "越谷高校", "冬季招待", "2026/12/12"]);

    const s1 = f.schedule(booking);
    expect(s1.writes.every((w: { row: number }) => w.row === 4)).toBe(true);
    expect([row[9], row[10]]).toEqual(["12/20(日) 13:00", "12/27(日) 15:00"]);

    expect(f.schedule(booking).writes).toEqual([]); // 予約の再送
    expect(f.append(app).writes).toEqual([]); // 申込の再送
    expect(f.rowsOf("越谷花子")).toHaveLength(1);
    expect(f.rowsOf("春日部太郎")).toHaveLength(1); // 既存行はそのまま
  });

  it("2回目以降は生徒IDで照合する（シート側の学校名が手で書き換えられても同じ行）", () => {
    const f = flow();
    f.append(app);
    f.schedule(booking);
    f.rowsOf("越谷花子")[0][4] = "越谷（手入力で変更）";
    const p = f.schedule({ ...booking, interview: "12/28(月) 16:00" });
    expect(p.writes).toEqual([{ row: 4, col: 11, header: "三者面談実施日", value: "12/28(月) 16:00" }]);
    expect(f.rowsOf("越谷花子")).toHaveLength(1);
  });
});
