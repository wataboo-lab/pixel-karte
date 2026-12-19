# Pixelカルテ LINE連携ブリッジ

店舗・LINEアカウントごとに別Worker、別D1、別資格を用意します。本体0.6.0、スキーマ13用です。L Harnessの未確認部分は仮のAPI契約です。隔離環境でテスト用アカウントと架空データによる照合を終えるまで実運用には使えません。

## 導入手順

1. 店主と対象アカウント、既存リソース、保持期間、費用条件、復旧手順を確認します。既存の運用エージェントと直接Webhookの配信は停止し、取得済み指示と既存の紐付けを照合します。新規構築や切り替えは店主承認後に行います。
2. リポジトリのルートで `npm run check` と `npm test` を実行します。テストはメモリ内SQLite、生成したテスト資格とモック通信を使います。実キー、外部サービス、ローカルの既存DBは不要です。
3. 店舗用の非管理ファイルに `bridge/wrangler.toml` を同じ階層で複製します。Worker名、専用D1の名前とダミーのIDを店舗用に差し替えます。バインド名は `STATE` です。本体DBは指定しません。新規の隔離DBにだけ `bridge/migrations/0001_state.sql` を適用します。ローカル確認例は bridge ディレクトリで `../node_modules/.bin/wrangler d1 migrations apply STATE --local --config wrangler.local.toml` です。既存D1を初期化しないでください。
4. Worker設定に `LINE_ACCOUNT_ID`、`HARNESS_ORIGIN`、`PIXEL_ORIGIN` を登録します。オリジンは末尾スラッシュやパスのないHTTPSです。Pixel側には `LINE_BRIDGE_ORIGIN` と下記の共有Secretを登録します。接続先の店舗を照合し、リダイレクトを使わずに接続します。Access等の認証画面へ転送される構成では機械間の認証経路を先に確認してください。
5. 本体のオーナー設定で下書き、顧客紐付け、エージェント投入、予約台帳、LINE連携を有効にします。フォームの項目対応表も設定します。来店後フォローは別途許可された場合だけ有効にします。外部AI連携の資格の種類で「LINEブリッジ専用」を選び、送信する場合だけフォロー取得・結果報告を許可します。発行した資格は直ちにSecretへ移します。
6. 次のSecretを安全な入力画面で設定します。平文を設定ファイル、コマンド引数、履歴、ログに残さず、セットアップ資格を転用しません。検索語を含むURLやリクエスト・応答の記録も無効にします。隔離Workerで検索、承認、予約変更・取消、回答、送信、停止を確認してからCronを有効にします。

| 設定先 | Secret | 用途 |
|---|---|---|
| ブリッジ | STAFF_KEY | 友だち一覧専用。messages:read のstaff資格。履歴は呼ばない |
| ブリッジ | RESERVATION_KEY | 予約一覧の読取のみ |
| ブリッジ | FORM_KEY | フォーム回答の読取のみ |
| ブリッジ | SEND_KEY | 承認済みお礼の送信のみ。未設定なら取得も停止 |
| ブリッジ | PIXEL_TOKEN | 店舗発行のブリッジ専用資格。顧客検索や一般の下書き作成は不可 |
| ブリッジと本体 | SEARCH_TOKEN と LINE_SEARCH_TOKEN | 同一店舗だけで共有する十分に長い乱数。検索専用 |

## 照合するAPI契約

- 顧客画面の「LINEと紐付ける」から本体の POST /api/v1/line/search を呼びます。本体が共有資格付きで POST /search を呼び、ブリッジが GET /api/friends に search、lineAccountId、limit=20 を渡します。別アカウントの候補を除外し、id、lineAccountId、displayName、pictureUrl だけを返します。アイコンは profile.line-scdn.net と obs.line-scdn.net のHTTPSに限定します。本人確認後、POST /api/v1/line/propose で候補を再検索し、下書きを承認して確定します。表示名やアイコンだけで判断しません。
- L Harness側の認証は仮にBearer、一覧の応答は items 配列です。staff資格の本番認証、各権限、応答の入れ子、画像配信元、識別子の型を確認してください。識別子は英数字・ハイフン・下線の1〜96文字を仮定し、l-harness の external_id は `lh:<lineAccountId>:<内部id>` とします。通知・予約・回答の friendId と一覧の id の一致を必ず確認します。lineUserId や既存の単独IDへの推測による変換はしません。未紐付け予約に表示名は付けません。表示名だけの取得方法は未確認です。詳細APIは使用しません。
- 予約は GET /api/reservations に lineAccountId と limit=500 を渡し、id、lineAccountId、friendId、startsAt、endsAt、menu、status、updatedAt を想定します。日時はタイムゾーン付きで、予約IDと更新日時から冪等キーを計算します。本体 POST /api/v1/agent/drafts に source_status、source_updated_at を併記します。pending と confirmed は仮予約または下書き、cancelled は取消です。台帳が正本です。初回取得時に既に取消済みで対象のないものは409となり、照合が必要です。
- フォームは GET /api/forms/responses に lineAccountId を渡し全件取得します。formId、id（回答ID）、lineAccountId、friendId、friendName、answers（文字列辞書）を想定します。POST /api/v1/agent/forms の friend_name は下書きの原文だけに残ります。フォームIDと回答IDの組で重複を防ぎます。メッセージ関連の予約キーは回答項目に使わないでください。通知、メッセージ履歴、返信トークンは扱いません。
- お礼は1巡回1件です。POST /api/v1/agent/followups/claim の thanks に lineAccountId を指定し、承認済みで指定時刻から24時間以内の指示だけを対象とします。期限の専用項目がないため24時間は暫定です。取得番号をD1に先に確保し、同じ資格で /followups/check を通過してから POST /api/messages/send に lineAccountId、friendId、承認済みの message をそのまま送ります。成功応答は仮に sent が真の場合だけです。/followups/report で報告します。リマインダー予約は従来の別運用です。ブリッジでは取得しません。

## 巡回と障害対応

Cron は5分ごとです。予約とお礼は5分、フォームは15分間隔です。各処理の前に POST /api/v1/agent/bridge/status で資格と設定を確認します。401・403・429では60分、通信障害等では15分待ちます。投入は種別ごとに10件まで、400・409は該当IDを60分保留します。本体の投入上限は資格ごとに1日100件です。予約の一覧外に落ちた変更は自動復旧できません。回答全件と受領IDの走査時間、D1の読み書き、無料枠への影響は件数を増やして確認します。

店舗の専用D1で次を確認します。時刻はUnixミリ秒です。本体設定の接続・未処理通知は従来のWebhook用です。

```sql
SELECT job, last_success, next_run, pending FROM jobs;
SELECT count(*) FROM deliveries WHERE sent_at IS NULL;
SELECT count(*) FROM deliveries WHERE sent_at IS NOT NULL AND reported_at IS NULL;
```

予約・回答の pending は最終取得範囲の未受領件数と保留分です。一覧自体の障害は last_success の停滞で確認します。お礼の pending は取得を記録できた未報告件数です。送信成功後は報告だけを再試行します。取得応答の消失、確認直後の停止、送信結果不明、D1障害時は本体の取得済み指示と送信履歴を店側で照合し、自動再送しません。外部送信の開始後は停止で取り消せません。資格交換前に未報告分と処理中の予約を照合してください。既存APIでは旧資格の予約変更や送信報告を新資格で引き継げません。

## 切り戻し

本体でLINE連携とフォローをオフにし、Cronを停止します。ブリッジ専用資格を失効し、共有Secretを外します。D1を消去せず、未報告送信、未取込の予約・回答、複合IDと旧IDの対応を照合します。必要なら本体を前版に戻せます。本体DBの移行はありません。従来の[直接Webhook手順](../docs/line-setup.md)へ戻す場合は旧資格と宛先を点検してから再開します。新旧経路を同時に稼働させないでください。
