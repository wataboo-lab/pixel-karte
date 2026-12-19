# Pixelカルテ LINE連携ブリッジ

店舗・LINEアカウントごとに別Worker、別D1、別資格を用意します。本体スキーマ15用です。[移行と切り戻し](../docs/operations.md)を確認し、本体には0015まで適用します。隔離環境でテスト用アカウントと架空データによる照合を終えるまで実運用には使えません。

Worker間通信にはブリッジの `HARNESS`（専用L Harness）と `PIXEL`（本体）、本体の `BRIDGE`（ブリッジ）のサービスバインディングが必須です。通常のHTTPS接続には切り替えません。検証時はブリッジの `[vars]` に `DISABLE_SEND = "true"` を指定し、お礼の取得・送信・再報告を停止します。

## 導入手順

1. 店主と対象アカウント、既存リソース、保持期間、費用条件、復旧手順を確認します。既存の運用エージェントと直接Webhookの配信は停止し、取得済み指示と既存の紐付けを照合します。新規構築や切り替えは店主承認後に行います。
2. リポジトリのルートで `npm run check` と `npm test` を実行します。テストはメモリ内SQLite、生成したテスト資格とモック通信を使います。実キー、外部サービス、ローカルの既存DBは不要です。
3. 店舗用の非管理ファイルに `bridge/wrangler.toml` を同じ階層で複製します。Worker名、専用D1の名前とダミーのIDを店舗用に差し替えます。バインド名は `STATE` です。本体DBは指定しません。新規の隔離DBにだけ `bridge/migrations/0001_state.sql` を適用します。ローカル確認例は bridge ディレクトリで `../node_modules/.bin/wrangler d1 migrations apply STATE --local --config wrangler.local.toml` です。既存D1を初期化しないでください。
4. Worker設定に `LINE_ACCOUNT_ID`、`FORM_IDS`（例 `sample-a,sample-b`。空ならフォーム取得を停止）、`HARNESS_ORIGIN`、`PIXEL_ORIGIN` を登録します。オリジンは末尾スラッシュやパスのないHTTPSです。Pixel側には `LINE_BRIDGE_ORIGIN` と下記の共有Secretを登録します。接続先の店舗を照合し、リダイレクトを使わずに接続します。Access等の認証画面へ転送される構成では機械間の認証経路を先に確認してください。
5. 本体のオーナー設定で下書き、顧客紐付け、エージェント投入、予約台帳、LINE連携を有効にします。フォームの項目対応表も設定します。来店後フォローは別途許可された場合だけ有効にします。外部AI連携の資格の種類で「LINEブリッジ専用」を選び、送信する場合だけフォロー取得・結果報告を許可します。発行した資格は直ちにSecretへ移します。
6. 次のSecretを安全な入力画面で設定します。平文を設定ファイル、コマンド引数、履歴、ログに残さず、セットアップ資格を転用しません。検索語を含むURLやリクエスト・応答の記録も無効にします。隔離Workerで検索、承認、予約変更・取消、回答、送信、停止を確認してからCronを有効にします。

| 設定先 | Secret | 用途 |
|---|---|---|
| ブリッジ | STAFF_KEY | 友だち一覧専用。messages:read のstaff資格。履歴は呼ばない |
| ブリッジ | OWNER_KEY | 予約・フォーム取得と送信に共用するownerキー級の資格。強い権限を持つためブリッジのSecretだけに置き、本体や運用エージェントには渡さない |
| ブリッジ | PIXEL_TOKEN | 店舗発行のブリッジ専用資格。顧客検索や一般の下書き作成は不可 |
| ブリッジと本体 | SEARCH_TOKEN と LINE_SEARCH_TOKEN | 同一店舗だけで共有する十分に長い乱数。検索専用 |

## 照合するAPI契約

- 本体の POST /api/v1/line/search から共有資格付きで POST /search を呼びます。ブリッジは STAFF_KEY で GET /api/friends に lineAccountId、limit=100、offset を渡し、同一アカウントの候補を取得します。絞り込み語はPOST本文のみ。表示名の部分一致で絞り、createdAt の降順（日時不明は末尾、同順位は取得順）で返します。上流50ページを超える場合は不完全な一覧を返さず失敗します。
- 候補は id、lineAccountId、displayName、pictureUrl のみ。アイコンは profile.line-scdn.net と obs.line-scdn.net のHTTPSに限定します。本体が紐付け済みを除き50件ずつ表示します。本人確認後の POST /api/v1/line/link は内部IDで再取得し、アカウント・表示名・アイコンも一致した場合だけ直接登録します。従来の POST /api/v1/line/propose は下書き経由です。検索語・表示名・アイコンURLをログに残しません。
- L Harness側はBearer認証です。[公開版 v0.26.2 の友だち一覧と個別送信](https://github.com/Shudesu/line-harness-oss/blob/v0.26.2/apps/worker/src/routes/friends.ts)に従い、検索は success が真のとき data.items を読みます。total、hasNextPage も data 内です。識別子は英数字・ハイフン・下線の1〜96文字を仮定し、l-harness の external_id は `lh:<lineAccountId>:<内部id>` とします。通知・予約・回答の friendId と一覧の id の一致を必ず確認します。lineUserId や既存の単独IDへの推測による変換はしません。未紐付け予約に表示名は付けません。表示名だけの取得方法は未確認です。詳細APIは使用しません。
- [予約](https://github.com/Shudesu/line-harness-oss/blob/v0.26.2/apps/worker/src/routes/booking.ts)は `GET /api/booking/admin/requests?account_id=…&status=all` の requests（最大500件）です。line_account_id を照合し、id と日本時間の updated_at（時差表記なし）から冪等キーと版を決めます。friend_id、UTCの starts_at・ends_at、menu_name を使用し、menu_id は転送しません。requested を本体の pending に変換し、confirmed も台帳では仮予約または下書きです。明示的な cancelled だけを取消とし、対象なしの409は保留します。
- [フォーム](https://github.com/Shudesu/line-harness-oss/blob/v0.26.2/apps/worker/src/routes/forms.ts)は設定したIDごとに `GET /api/forms/{id}/submissions` を呼び、success が真のとき data 配列を読みます。応答にアカウントIDがないため、対象アカウント専用のフォームだけを登録してください。formId が取得先と一致する回答を formId と id の組で一度だけ取り込みます。回答更新は取り込みません。friendId を複合IDに変換し、friendName はあれば下書き原文に残します。createdAt は来店日時には使いません。回答 data の項目キーはそのまま、文字列配列は順に改行で結合し、空配列は空文字にします。文字列・文字列配列以外は保留します。message、replyToken 等は除外します。通知やメッセージ履歴は取得しません。
- お礼は1巡回1件です。送信を止めるには本体のフォローをオフにします。ブリッジ専用資格にフォロー権限がなければ取得しません。`POST /api/v1/agent/followups/claim` に thanks と lineAccountId を指定し、承認済みで指定時刻から24時間以内の指示だけを対象とします。取得番号をD1に先に確保し、同じ資格で /followups/check を通過してから `POST /api/friends/{内部id}/messages` に messageType を text、content を承認文、trackLinks を false として渡します。自動リンク変換を抑えるためです。`Idempotency-Key` は `pixel-thanks-{アカウントID}-{指示番号}` で固定します。HTTP 2xx、success が真、data.messageId が空でない文字列の場合だけ /followups/report で成功報告します。ブリッジに文面は保存しません。リマインダーは取得しません。

未確認なのは導入先と公開版の差、staff資格の認証、ownerキー級より狭い送信権限の可否、内部IDの対応、画像配信元、実際の送信応答・着信・通数です。既存の追跡URLは trackLinks が false でも変更され得ます。隔離環境で文面と二重送信防止を確認してください。予約やフォームに伴う自動Pushも別途確認します。

## 巡回と障害対応

Cron は5分ごとです。予約とお礼は5分、フォームは15分間隔です。各処理の前に POST /api/v1/agent/bridge/status で資格と設定を確認します。401・403・429では60分、通信障害等では15分待ちます。投入は種別ごとに10件まで、400・409は該当IDを60分保留します。本体の投入上限は資格ごとに1日100件です。予約の一覧外に落ちた変更は自動復旧できません。回答全件と受領IDの走査時間、D1の読み書き、無料枠への影響は件数を増やして確認します。

本体のオーナー設定「LINE連携」→「LINEブリッジ」に予約・フォーム・お礼ごとの未処理件数、状態、最終報告日時を表示します。各処理後にブリッジ専用資格で `POST /api/v1/agent/bridge/report` へ job、pending、state だけを送ります。本体が受信時刻を付け、種別ごとに最新1件を保持します。報告失敗時は次回巡回で再集計します。画面を開いた時点で20分を超えて更新がなければ、停止・資格・待機間隔を確認してください。連携オフや失効中は報告も止まり、以前の値が残ります。

「送信停止・要照合」は該当指示の自動再送を止めた状態です。別の承認済み指示は巡回を続けます。取得応答が失われた場合に備え、本体は同じ資格で取得済みの未報告件数も照合します。「送信済み・報告待ち」では送信成功の報告だけを再試行します。取得前の指示は従来の「承認済み未送信」に含まれます。

店舗の専用D1で次を確認します。時刻はUnixミリ秒です。本体設定の接続・未処理通知は従来のWebhook用です。

```sql
SELECT job, last_success, next_run, pending FROM jobs;
SELECT count(*) FROM deliveries WHERE sent_at IS NULL;
SELECT count(*) FROM deliveries WHERE sent_at IS NOT NULL AND reported_at IS NULL;
```

予約・回答の pending は最終取得範囲の未受領件数と保留分です。一覧自体の障害は last_success の停滞で確認します。お礼の pending は取得を記録できた未報告件数です。送信成功後は報告だけを再試行します。取得応答の消失、確認直後の停止、送信結果不明、D1障害時は本体の取得済み指示と送信履歴を店側で照合し、自動再送しません。外部送信の開始後は停止で取り消せません。資格交換前に未報告分と処理中の予約を照合してください。既存APIでは旧資格の予約変更や送信報告を新資格で引き継げません。

## 切り戻し

本体でLINE連携とフォローをオフにし、Cronを停止します。ブリッジ専用資格を失効し、共有Secretを外します。D1を消去せず、未報告送信、未取込の予約・回答、複合IDと旧IDの対応を照合します。必要なら本体を前版に戻せます。本体の追加表は残します。従来の[直接Webhook手順](../docs/line-setup.md)へ戻す場合は旧資格と宛先を点検してから再開します。新旧経路を同時に稼働させないでください。
