import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const m = vi.hoisted(() => ({ sendSlack: vi.fn(), sendLineText: vi.fn(), db: {} as Record<string, { data: unknown; error: unknown }> }));
vi.mock("@/lib/notify/slack", () => ({ sendSlack: m.sendSlack }));
vi.mock("@/lib/line/sendLineNotification", () => ({ sendLineText: m.sendLineText }));
// supabase のクエリ（from().select().eq()...）を、テーブル名ごとの結果を返す thenable で置き換える
vi.mock("@/lib/supabase/adminClient", () => {
  const q = (table: string) => {
    const res = () => m.db[table] ?? { data: null, error: null };
    const chain: Record<string, unknown> = {};
    for (const f of ["select", "eq", "in"]) chain[f] = () => chain;
    chain.maybeSingle = async () => res();
    chain.then = (ok: (v: unknown) => unknown) => Promise.resolve(res()).then(ok);
    return chain;
  };
  return { supabaseAdmin: { from: q } };
});

import { appendStudentsToSheet, sheetDate, sheetDateTime, syncScheduleToSheet } from "./sheetSync";

const fetchMock = vi.fn();
const reply = (result: object | null, ok = true) =>
  fetchMock.mockResolvedValue(new Response(JSON.stringify(ok ? { ok, result } : { ok, error: "unauthorized" }), { status: 200 }));
const sent = () => JSON.parse(fetchMock.mock.calls[0][1].body as string);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  process.env.SHEET_WEBHOOK_URL = "https://script.example.invalid/exec";
  process.env.SHEET_WEBHOOK_SECRET = "sheet-secret";
  delete process.env.SHEET_SYNC_DRY_RUN;
  m.db = {
    schedule_students: { data: { name: "テスト 太郎", school: "例高校", grade: "高1", phone: "090", email: "a@b" }, error: null },
    schedule_appointments: {
      data: [
        { kind: "interview", start_at: "2026-12-19T08:00:00Z" },
        { kind: "test", start_at: "2026-12-13T08:00:00Z" },
        { kind: "test", start_at: "2026-12-12T08:00:00Z" },
      ],
      error: null,
    },
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

describe("書式", () => {
  it("日時はシートの書き方（半角かっこ）、申込日はシートが日付として読む形", () => {
    expect(sheetDateTime("2026-12-12T08:00:00Z")).toBe("12/12(土) 17:00");
    expect(sheetDate("2026-12-11T16:00:00Z")).toBe("2026/12/12");
  });
});

describe("申込の生徒を追加", () => {
  const s = { studentId: "stu_mail_1", rawType: "special_invite", name: "テスト 太郎", grade: "高1", school: "例高校", rawTypeLabel: "特別招待講習", appliedAt: "2026-12-12T01:00:00Z" };
  it("冬期特別招待講習以外の申込は送らない", async () => {
    await appendStudentsToSheet([{ ...s, rawType: "document_request", rawTypeLabel: "資料請求" }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("未設定なら何もしない", async () => {
    delete process.env.SHEET_WEBHOOK_URL;
    await appendStudentsToSheet([s]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("合言葉と生徒を送る。問題なければ通知しない", async () => {
    reply({ status: "added", writes: [], review: [], info: [] });
    await appendStudentsToSheet([s]);
    expect(sent()).toMatchObject({ secret: "sheet-secret", dryRun: false, action: "append", students: [{ studentId: "stu_mail_1", name: "テスト 太郎", appliedAt: "2026/12/12" }] });
    expect(m.sendSlack).not.toHaveBeenCalled();
  });
  it("失敗したら Slack に知らせる（例外は出さない）", async () => {
    fetchMock.mockRejectedValue(new Error("network"));
    await appendStudentsToSheet([s]);
    expect(m.sendSlack).toHaveBeenCalledTimes(1);
  });
});

describe("予約日時の反映", () => {
  it("DBの有効な予約から値を作る（テストは日付順に改行、三者は最も早いもの）。電話・メールは送らない", async () => {
    reply({ status: "written", writes: [], review: [], info: [] });
    await syncScheduleToSheet({ studentId: "stu_1", applicationId: "app_1" });
    const body = sent();
    expect(body).toMatchObject({ action: "schedule", key: "st:stu_1", studentId: "stu_1", name: "テスト 太郎", school: "例高校", grade: "高1", test: "12/12(土) 17:00\n12/13(日) 17:00", interview: "12/19(土) 17:00" });
    expect(JSON.stringify(body)).not.toMatch(/090|a@b/);
    expect(m.sendSlack).not.toHaveBeenCalled();
  });
  it("生徒IDが無ければ申込IDで照合キーを作る", async () => {
    m.db.schedule_applications = m.db.schedule_students;
    reply({ status: "unchanged", writes: [], review: [], info: [] });
    await syncScheduleToSheet({ studentId: null, applicationId: "app_1" });
    expect(sent().key).toBe("ap:app_1");
  });
  it("要確認は Slack と LINE、お知らせは Slack のみ", async () => {
    reply({ status: "not_found", writes: [], review: ["本人不明"], info: ["上書きしました"] });
    await syncScheduleToSheet({ studentId: "stu_1", applicationId: null });
    expect(m.sendLineText).toHaveBeenCalledTimes(1);
    expect(m.sendLineText.mock.calls[0][0]).toContain("本人不明");
    expect(m.sendSlack).toHaveBeenCalledTimes(2);
  });
  it("試行モードでは dryRun を送り、行・列・値を Slack に送る", async () => {
    process.env.SHEET_SYNC_DRY_RUN = "1";
    reply({ status: "written", dryRun: true, writes: [{ row: 12, header: "学力診断テスト実施日", value: "12/12(土) 17:00\n12/13(日) 17:00" }], review: [], info: [] });
    await syncScheduleToSheet({ studentId: "stu_1", applicationId: null });
    expect(sent().dryRun).toBe(true);
    expect(m.sendSlack.mock.calls[0][0]).toContain("12行目「学力診断テスト実施日」← 12/12(土) 17:00、12/13(日) 17:00");
    expect(m.sendLineText).not.toHaveBeenCalled();
  });
  it("拒否・DB読み取り失敗は Slack に知らせ、例外は出さない", async () => {
    reply(null, false);
    await syncScheduleToSheet({ studentId: "stu_1", applicationId: null });
    m.db.schedule_appointments = { data: null, error: { message: "x" } };
    await syncScheduleToSheet({ studentId: "stu_1", applicationId: null });
    expect(m.sendSlack).toHaveBeenCalledTimes(2);
  });
});
