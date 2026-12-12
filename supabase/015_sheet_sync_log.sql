-- 015: 一般生フォロー（試作）タブへの自動反映の記録
-- 申込保存 → シート書き込みの成否を、内部ID（生徒ID・申込ID・メール取込ID）で追えるようにする。
-- 氏名・日時・電話番号・メールなどの個人情報は持たない（行番号と、書いた列の見出しだけ）。
-- 影響: 新しいテーブルを1つ作るだけ。既存のテーブル・データは変更・削除しない。何度実行しても同じ結果。

CREATE TABLE IF NOT EXISTS schedule_sheet_sync_log (
  id              BIGSERIAL PRIMARY KEY,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  action          TEXT NOT NULL,             -- 'append'（申込）| 'schedule'（予約）
  student_id      TEXT,
  application_id  TEXT,
  mail_ingest_id  TEXT,                      -- schedule_mail_ingests.id
  outcome         TEXT NOT NULL,             -- added | exists_by_id | exists_matched | written | written_partial | unchanged | no_booking | review | not_configured | skipped_type | failed | lookup_failed
  reason          TEXT,                      -- not_found | ambiguous | same_name_unresolved | manual_differs | formula など
  sheet_row       INTEGER,                   -- 対象の行番号
  columns         TEXT[] NOT NULL DEFAULT '{}', -- 書いた列の見出し（値は持たない）
  matched_by      TEXT,                      -- id | name_school_grade
  dry_run         BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_sheet_sync_log_student ON schedule_sheet_sync_log (student_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sheet_sync_log_ingest ON schedule_sheet_sync_log (mail_ingest_id);

-- サーバー（service role）だけが読み書きする
ALTER TABLE schedule_sheet_sync_log ENABLE ROW LEVEL SECURITY;
