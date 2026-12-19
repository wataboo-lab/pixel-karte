# 店舗の運用エージェント向け手順

[ブリッジ](../bridge/README.md)では以下の手動巡回や通知の補完を行いません。ブリッジ運用時は検索用staffキーと予約・フォーム・送信用のownerキー級の鍵をブリッジのSecretだけに置きます。通常の運用資格とブリッジ専用資格は分けてください。

店舗ごとに秘密保管庫を分離する。L Harness の owner キーはエージェント内でのみ使用する。Pixelカルテには日常用の専用トークンでアクセスする。店舗のセットアップ資格、署名鍵、他店の資格は使わない。ヘッダー、本文、ID、応答をログや会話に出さない。以下は架空の入力例。パスは /api/v1/agent 基準、POST は JSON、認証は Bearer 方式。

## 読み込み

- 予約は約5分、事前フォームは約15分ごとに更新分をページ末尾まで読む。隔離少件数での目安なので負荷と件数で調整する。最後に成功した位置から少し重ねて取得し、全件の受領確認後に進める。Webhook の自動再送はない。友だち・問い合わせ・タグの差分も確認し、欠落の疑いは店舗に照合を依頼する。本文や返信トークンを取得・転送しない。
- 予約は POST /drafts。変更ごとに新しい冪等キーを使い、再試行時は同じキーと入力を使う。取消は content 内の source_system、external_id と action が cancel の指定だけを送る。顧客未確定なら下書き、紐付け済みなら仮予約。GET /drafts/{id} と GET /reservations/{reservation_id} で状態だけ照会できる。

```json
{"schema_version":1,"kind":"reservation","idempotency_key":"sample-booking-v1","content":{"source_system":"l-harness","external_id":"sample-booking","customer_system":"l-harness","customer_external_id":"sample-friend","starts_at":"2099-02-01T10:00+09:00","ends_at":"2099-02-01T11:00+09:00","courses":["架空コース"]}}
```

- フォームは POST /forms。フォームIDと回答IDの組を固定し、回答は項目キー別の文字列にする。来店日時が不明なら visited_at を省略する。受付日時が仮入力され、スタッフが来店日時を確認してから承認する。未対応項目はメモに入る。顧客を推定して確定しない。

```json
{"schema_version":1,"form_id":"sample-form","response_id":"sample-answer","friend_id":"sample-friend","answers":{"question1":"架空の回答"}}
```

同じデータの再投入は同じ受付番号になる。400・409 は店に確認し、401・403 は権限と設定を確認する。429 は日次枠・一時制限を確認して待つ。通信障害は間隔を延ばし同じ入力で再試行する。確定、削除、権限変更、直接のカルテ編集は禁止。

## 承認された指示の実行

店舗が送信運用を許可した場合だけ専用権限を使う。POST /followups/claim に {"kind":"thanks"} または {"kind":"reminder"} を送る。items が空なら終了。キーが指示番号で、値は external_id、message、scheduled_at（UTC）のみ。取得時に引き渡し済みになる。番号を店舗の保護された実行台帳に記録し、同じ指示を二度実行しない。お礼は指定時刻以降に承認済みの文面をそのまま送る。リマインドは来店確定と指定時間を使い L Harness のリマインダへ一度だけ登録する。別途手動配信しない。宛先・時刻・配信枠や重複に疑義があれば保留する。

実際の送信成功を確認後、取得した資格で POST /followups/report に {"id":1,"sent":true} を送る。予約登録だけでは送信済みにしない。報告の再試行は可能。取得応答の消失・結果不明・失敗時は送信を再試行せず、店舗が履歴を照合する。未報告分は再取得できない。承認外の自動送信、文面変更、カルテ情報の追加は禁止。
