import "server-only";
import { formatJstDateTime, formatJstTime } from "../datetime/jst";

export function isLineNotificationConfigured(): boolean {
  return !!(process.env.LINE_CHANNEL_ACCESS_TOKEN && process.env.LINE_TARGET_ID);
}

interface LineNotificationInput {
  applicantName: string;
  rawTypeLabel: string;
  school: string;
  grade: string;
  phone: string;
  testSegments: { startAt: string; endAt: string; dayIndex: number }[];
  interviewSlot: { startAt: string; endAt: string } | null;
}

// 送信失敗は予約自体の成立に影響させない（メール通知と同じ方針）。
export async function sendLineNotification(input: LineNotificationInput): Promise<void> {
  if (!isLineNotificationConfigured()) return;

  const lines: string[] = [
    "【新しい予約】",
    `氏名：${input.applicantName}`,
    `種別：${input.rawTypeLabel}`,
    `学校/学年：${input.school} / ${input.grade}`,
    `電話：${input.phone}`,
  ];

  const sortedTests = [...input.testSegments].sort((a, b) => a.dayIndex - b.dayIndex);
  for (const t of sortedTests) {
    lines.push(`学力診断テスト（${t.dayIndex + 1}日目）：${formatJstDateTime(t.startAt)}〜${formatJstTime(t.endAt)}`);
  }
  if (input.interviewSlot) {
    lines.push(`初回三者面談：${formatJstDateTime(input.interviewSlot.startAt)}〜${formatJstTime(input.interviewSlot.endAt)}`);
  }
  lines.push("詳細はこちら：https://toshin-kasukabe-yoyaku.vercel.app/staff");

  await sendLineText(lines.join("\n"));
}

// 任意の本文を LINE（LINE_TARGET_ID）へ送る。未設定・失敗なら false（例外は出さない）。
export async function sendLineText(text: string): Promise<boolean> {
  if (!isLineNotificationConfigured()) return false;
  try {
    const res = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        to: process.env.LINE_TARGET_ID,
        messages: [{ type: "text", text }],
      }),
    });
    if (!res.ok) {
      // eslint-disable-next-line no-console
      console.error("LINE notification rejected", res.status, await res.text());
      return false;
    }
    return true;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("LINE notification failed", err);
    return false;
  }
}
