import "server-only";
import { jstParts, formatJstDateTime } from "@/lib/datetime/jst";
import { sendSlack } from "@/lib/notify/slack";
import { sendLineText } from "@/lib/line/sendLineNotification";
import { supabaseAdmin } from "@/lib/supabase/adminClient";

// 一般生フォロー（試作）タブ（Apps Script のウェブアプリ。scripts/sheet-sync.gs）へ書き込む。
// URL と合言葉は環境変数 SHEET_WEBHOOK_URL / SHEET_WEBHOOK_SECRET（秘密。コード・ログに出さない）。未設定なら何もしない。
// SHEET_SYNC_DRY_RUN=1 の間は書き込まず、「どの行・列に何が入るか」を Slack に送るだけにする。
// 失敗しても本処理（取込・予約・既存の通知）は止めない。電話番号・メール・相談内容は送らない。

export interface SheetStudent {
  studentId: string; // 予約と共通の生徒ID（シートの行に見えない形で紐づけ、次回以降の照合で優先する）
  ingestId: string; // メール取込の記録ID（schedule_mail_ingests.id）。追跡用
  rawType: string; // special_invite（冬期特別招待講習）だけをシートに追加する
  name: string;
  grade: string;
  school: string;
  rawTypeLabel: string; // 例: 特別招待講習（シートの「属性」への読み替えは Apps Script 側）
  appliedAt: string | null; // ISO
}

interface SheetResult {
  status: string;
  dryRun?: boolean;
  writes?: { row: number; header: string; value: string }[];
  review?: string[]; // 要確認（Slack と LINE）
  info?: string[]; // お知らせ（Slack のみ）
  items?: SyncItem[]; // 生徒IDごとの結果（個人情報なし）
}

interface SyncItem {
  studentId?: string;
  ingestId?: string;
  outcome?: string; // added | exists_by_id | exists_matched | written | written_partial | unchanged | no_booking | review
  reason?: string; // not_found | ambiguous | same_name_unresolved | manual_differs | formula | ...
  row?: number;
  columns?: string[]; // 書いた列の見出し（値は持たない）
  matchedBy?: string; // id | name_school_grade
}

interface TraceRow {
  action: "append" | "schedule";
  studentId?: string | null;
  applicationId?: string | null;
  ingestId?: string | null;
  outcome: string; // 上の outcome に加え not_configured | skipped_type | failed | lookup_failed
  reason?: string | null;
  row?: number | null;
  columns?: string[];
  matchedBy?: string | null;
}

// 申込保存 → シート書き込みの成否を内部IDで追えるように残す（氏名・日時などの個人情報は残さない）。
// DB（schedule_sheet_sync_log）と Vercel のログの両方。記録に失敗しても本処理は止めない。
async function trace(rows: TraceRow[]): Promise<void> {
  if (rows.length === 0) return;
  const dryRun = isSheetSyncConfigured() && isDryRun();
  for (const r of rows) {
    console.log(
      `sheet_sync action=${r.action} student=${r.studentId ?? "-"} application=${r.applicationId ?? "-"} ingest=${r.ingestId ?? "-"} outcome=${r.outcome} reason=${r.reason ?? "-"} row=${r.row ?? "-"} by=${r.matchedBy ?? "-"} dryRun=${dryRun}`
    );
  }
  try {
    const { error } = await supabaseAdmin.from("schedule_sheet_sync_log").insert(
      rows.map((r) => ({
        action: r.action,
        student_id: r.studentId || null,
        application_id: r.applicationId || null,
        mail_ingest_id: r.ingestId || null,
        outcome: r.outcome,
        reason: r.reason || null,
        sheet_row: r.row ?? null,
        columns: r.columns ?? [],
        matched_by: r.matchedBy || null,
        dry_run: dryRun,
      }))
    );
    if (error) console.error("sheet sync trace insert failed", error.code ?? "");
  } catch {
    console.error("sheet sync trace insert failed");
  }
}

export const isSheetSyncConfigured = () => !!(process.env.SHEET_WEBHOOK_URL && process.env.SHEET_WEBHOOK_SECRET);
const isDryRun = () => process.env.SHEET_SYNC_DRY_RUN === "1";

async function postToSheet(payload: object): Promise<SheetResult | null> {
  try {
    // Apps Script は 302 で結果のURLへ転送する。fetch は GET で追従し、その応答が結果になる
    const res = await fetch(process.env.SHEET_WEBHOOK_URL!, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ secret: process.env.SHEET_WEBHOOK_SECRET, dryRun: isDryRun(), ...payload }),
      signal: AbortSignal.timeout(15000),
    });
    const json = (await res.json().catch(() => null)) as { ok?: boolean; result?: SheetResult; error?: string } | null;
    if (!res.ok || !json?.ok || !json.result) {
      console.error("sheet sync rejected", res.status, json?.error ?? "");
      return null;
    }
    return json.result;
  } catch {
    console.error("sheet sync failed"); // 詳細（URLを含み得る）は出さない
    return null;
  }
}

async function report(what: string, r: SheetResult | null): Promise<void> {
  if (!r) {
    await sendSlack(`⚠️ スプレッドシート（一般生フォロー）への${what}の書き込みに失敗しました。手で入力してください。`);
    return;
  }
  const review = r.review ?? [];
  const info = r.info ?? [];
  const tasks: Promise<unknown>[] = [];
  if (r.dryRun) {
    const writes = (r.writes ?? []).map((w) => `・${w.row}行目「${w.header}」← ${w.value === "" ? "（空欄にする）" : w.value.replace(/\n/g, "、")}`);
    const lines = [...writes, ...review.map((m) => `・要確認：${m}`), ...info.map((m) => `・${m}`)];
    if (lines.length) tasks.push(sendSlack(`🧪 シート連携の試行（書き込みはしていません）：${what}\n${lines.join("\n")}`));
  } else {
    if (review.length) {
      const msg = `⚠️ スプレッドシート（一般生フォロー）要確認\n${review.map((m) => `・${m}`).join("\n")}`;
      tasks.push(sendSlack(msg), sendLineText(msg));
    }
    if (info.length) tasks.push(sendSlack(`ℹ️ スプレッドシート（一般生フォロー）\n${info.map((m) => `・${m}`).join("\n")}`));
  }
  await Promise.all(tasks);
}

// 例: "2026/12/12"（シートが日付として読む）
export function sheetDate(iso: string): string {
  const p = jstParts(iso);
  return `${p.year}/${p.month}/${p.day}`;
}

// 例: "12/12(土) 17:00"（シートの既存の書き方に合わせて半角かっこ）
export function sheetDateTime(iso: string): string {
  return formatJstDateTime(iso).replace("（", "(").replace("）", ") ");
}

// 冬期特別招待講習の申込があった生徒を行として追加する（同じ人の行が既にあれば追加しない。予約前なので日程は空欄）。
export const SHEET_RAW_TYPES = ["special_invite"];
export async function appendStudentsToSheet(all: SheetStudent[]): Promise<void> {
  try {
    const students = all.filter((s) => SHEET_RAW_TYPES.includes(s.rawType));
    const base = (s: SheetStudent) => ({ action: "append" as const, studentId: s.studentId, ingestId: s.ingestId });
    const skipped = all.filter((s) => !SHEET_RAW_TYPES.includes(s.rawType)).map((s) => ({ ...base(s), outcome: "skipped_type", reason: s.rawType }));
    if (!isSheetSyncConfigured() || students.length === 0) {
      await trace([...skipped, ...students.map((s) => ({ ...base(s), outcome: "not_configured" }))]);
      return;
    }
    const r = await postToSheet({
      action: "append",
      students: students.map(({ rawType: _r, ...s }) => ({ ...s, appliedAt: s.appliedAt ? sheetDate(s.appliedAt) : "" })),
    });
    const items = new Map((r?.items ?? []).map((i) => [i.studentId, i]));
    await trace([
      ...skipped,
      ...students.map((s) => {
        const i = items.get(s.studentId);
        return { ...base(s), outcome: !r ? "failed" : i?.outcome ?? "unknown", reason: i?.reason, row: i?.row, columns: i?.columns };
      }),
    ]);
    await report(`新しい申込（${students.length}件）`, r);
  } catch {
    console.error("sheet append report failed");
  }
}

// その生徒の有効な予約（status=booked）から、学力診断テスト実施日・三者面談実施日の値を作ってシートに反映する。
// 予約の確定・日程変更・取消のたびに呼ぶ。同じ内容なら何も書かない（再通知しても二重にならない）。
export async function syncScheduleToSheet(key: { studentId: string | null; applicationId: string | null }): Promise<void> {
  if (!key.studentId && !key.applicationId) return;
  const base = { action: "schedule" as const, studentId: key.studentId, applicationId: key.applicationId };
  if (!isSheetSyncConfigured()) {
    await trace([{ ...base, outcome: "not_configured" }]);
    return;
  }
  try {
    const who = key.studentId
      ? await supabaseAdmin.from("schedule_students").select("name, school, grade").eq("id", key.studentId).maybeSingle()
      : await supabaseAdmin.from("schedule_applications").select("name, school, grade").eq("id", key.applicationId!).maybeSingle();
    const appts = await supabaseAdmin
      .from("schedule_appointments")
      .select("kind, start_at")
      .eq(key.studentId ? "student_id" : "application_id", (key.studentId ?? key.applicationId)!)
      .eq("status", "booked")
      .in("kind", ["test", "interview"]);
    if (who.error || !who.data || appts.error) {
      console.error("sheet sync lookup failed");
      await trace([{ ...base, outcome: "lookup_failed" }]);
      await report("予約日時", null);
      return;
    }
    const rows = [...(appts.data ?? [])].sort((a, b) => String(a.start_at).localeCompare(String(b.start_at)));
    const test = rows.filter((a) => a.kind === "test").map((a) => sheetDateTime(a.start_at)).join("\n");
    const firstInterview = rows.find((a) => a.kind === "interview"); // 初回三者＝最も早い有効な三者面談
    const s = who.data as { name: string; school: string | null; grade: string | null };
    const r = await postToSheet({
      action: "schedule",
      key: key.studentId ? `st:${key.studentId}` : `ap:${key.applicationId}`,
      studentId: key.studentId ?? "",
      name: s.name,
      school: s.school ?? "",
      grade: s.grade ?? "",
      test,
      interview: firstInterview ? sheetDateTime(firstInterview.start_at) : "",
    });
    const i = r?.items?.[0];
    await trace([{ ...base, outcome: !r ? "failed" : i?.outcome ?? "unknown", reason: i?.reason, row: i?.row, columns: i?.columns, matchedBy: i?.matchedBy }]);
    await report(`予約日時（${s.name}さん）`, r);
  } catch {
    console.error("sheet schedule sync failed");
  }
}
