# Pixelカルテ | 段階2・写真と手書き

1サロンにつき専用のCloudflareアカウント、Worker、D1を1つずつ使用します。日本語UIとAPIは同一オリジンです。実行時依存はAccessのJWT検証に使う jose のみです。画像は店舗ごとに任意で有効化できます。課金、顧客数制限、開発元向けの権限はありません。

**独立した検証用店舗・架空データ限定。実顧客の入力、既存店舗への配備、一般公開は禁止。** 実導入の条件は末尾を参照してください。

## スタッフIDでログイン

通常は店舗のURLでスタッフIDとパスワードを入力します。IDは半角英数字・ハイフン・アンダースコア・ピリオドの3〜32文字で、店舗内では大文字と小文字を区別せず一意です。パスワードは8文字以上で、他のサービスと使い回さないでください。保存するのはランダムなソルトとPBKDF2-HMAC-SHA256（10万回）の結果です。

**既存店舗では先にAccessを残したまま移行します。** [退避・復旧手順](docs/operations.md)を確認し、店主承認後に0005と新版を適用します。オーナーは従来のAccessで入り「ID・パスワード設定」で自分の資格を登録します。別のブラウザで店舗の `/login` を開き、新しいIDで「設定」でスタッフ一覧を開けることを確認してください。スタッフも本人が同じ入口から設定でき、オーナーが代行する場合はスタッフ一覧から設定します。全員の準備ができたら全経路のAccess保護を外し、Workerの旧ログイン用 `ACCESS_AUD` を削除して、JWTなしで再検証します。再設定用の設定は下記「入口の設定」を参照してください。

ログインは最長30日間です。5分無操作でのログアウトはありません。共有端末では離席時にOSをロックし、交代時は必ず「ログアウト」を押してください。

## ローカルで試す

Node.js 24系とnpmを使用します。以下はローカルDBだけを使います。実データは入力しないでください。

```sh
npm ci --include=optional
npx --no-install wrangler --version
node_modules/.bin/workerd --version
test -e .dev.vars || cp .env.example .dev.vars
npm run migrate
npm run seed
npm run check
npm test
npm run dev
```

成功表示でも workerd が欠ける場合があります。OS・CPU、空き容量とユーザー割当、npm の omit、レジストリとプロキシを確認してください。新しい隔離コピーで `npm ci --include=optional --cache /十分な空きのある専用ディレクトリ` を再実行し、両方の版表示とローカル migrate まで確認します。ロックファイルを消したり整合性検証を無効化したりしません。

http://127.0.0.1:8787/ を開きます。ローカル状態は .wrangler/ に保存されます。開発用メールはHTTPの localhost と 127.0.0.1 のみで有効です。外部公開やトンネル転送はしないでください。変更後は開発サーバーを再起動します。

| .dev.vars の DEV_USER_EMAIL | 結果 |
|---|---|
| owner@example.test | 閲覧・登録・編集・削除 |
| staff@example.test | 閲覧・登録・編集 |
| inactive@example.test または未登録 | 403 |
| 未設定でAccess認証・Cookieなし | ルートはログイン画面、業務APIは401 |

開発用メールで初回のID・パスワード設定後、DEV_USER_EMAILを外して再起動し、IDログインを試します。以下のスタッフ切替試験では先にログアウトしてください。

1. オーナーで架空の顧客を登録し、フリガナを「テスト」にして「てすと」で検索します。来店を登録し、編集後も再読み込みで反映されるか確認します。
2. スタッフに切り替え、同じ記録が見え、顧客・来店の削除ボタンが出ないことを確認します。別タブから同じ版を編集すると後の保存は409になります。
3. オーナーに戻して来店や顧客を削除します。確認ダイアログでカルテ番号・対象・来店件数を確認し、5分以内に承認すると再ログインなしで削除が確定します。非表示後の消去まで確認します。監査記録は以下で確認できます。

```sh
npx wrangler d1 execute DB --local --command "SELECT * FROM audit_events ORDER BY id DESC LIMIT 20"
```

npm test はメモリ上のSQLiteと模擬公開鍵を使い、Workerの認証・権限・検索・競合・監査などを検証します。Accessのログアウトは本番の /cdn-cgi/access/logout を利用します。ローカルでは開発用メールが有効な間、再読み込みでそのスタッフになります。

## 検証店舗の手動構築（以下は外部操作を含む手順書）

### 1. 対象確認と承認

検証専用アカウントの店主が `npx wrangler login` → `npx wrangler whoami`。ダッシュボードのアカウントIDと照合し、利用プラン、費用条件、Workers & Pages の全Worker・ルート、D1一覧、Access既存設定を確認します。対象違い、同名、既存データ、影響不明のリソースがあれば停止。上書き・再作成せず別途更新計画に切り替えます。

`cp -n wrangler.toml wrangler.salon.toml` で検証専用の非追跡設定を作り、先頭のセクション外に `account_id = "00000000000000000000000000000000"` を追加して対象IDに置換。環境変数による別アカウント指定を外し、name と database_name は未使用の検証名に変更します。以後すべて同じ設定を指定し、`npx wrangler d1 list --config wrangler.salon.toml` でも照合。作成先・差分・料金・停止条件を記録し、店主承認後だけ先に進みます。実設定は店舗管理の専用作業コピー内のこのファイルだけに置きます。鍵・出力・画像・移行対応表はリポジトリ外の店舗専用暗号化領域に限定します。

### 2. 入口の設定

HTTPSで `run_worker_first = true`、`preview_urls = false` を維持します。開発用のDEV_USER_EMAILは配備禁止です。通常ログインはスタッフIDとパスワードを使い、Accessは使いません。オーナーの再設定だけにCloudflare Accessのメールコードを使います。アプリからメールを送る設定は不要です。

1. Zero Trust → Integrations → Identity providers で [One-time PIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/) を追加します。
2. Access controls → Applications で [Self-hosted アプリ](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) を追加し、店舗ホストの **`/owner-reset` だけ**を指定します。`/`、`/login`、`/api/*` は対象外です。ログイン方法はOne-time PINのみ、AllowポリシーのEmailsには有効なオーナー本人の登録メールだけを指定します。
3. 店舗用Worker設定の `[vars]` に `ACCESS_ISSUER`（例 `https://example-team.cloudflareaccess.com`）と `OWNER_RESET_AUD`（専用アプリのApplication Audienceタグ）を設定して配備します。`ACCESS_AUD` は未設定にします。
4. ログイン画面の「オーナーでパスワードを忘れた方はこちら」からメールコードで本人確認し、新しいパスワードを設定します。JWTがない場合や台帳と一致しない場合は案内だけが表示されます。[運用と検証](docs/operations.md)も確認してください。

### 3. 新規DBと初回オーナー

以下の名前はダミーです。作成後に返る database_id を設定の DB に反映し、バインディングの重複がないことを確認してから移行します。

```sh
npx wrangler d1 create pixel-karte-demo --config wrangler.salon.toml
npx wrangler d1 migrations apply DB --remote --config wrangler.salon.toml
npx wrangler deploy --config wrangler.salon.toml
```

空台帳では業務APIを利用できません。最初のログイン者に権限を与えません。新規店舗では指定した店主だけが、隔離した店舗端末のBashで次のように初期パスワードを非表示で入力し、ハッシュを作ります。平文をSQL・引数・履歴に残さず、ハッシュも外部へ共有しません。

```sh
read -rs -p '初期パスワード（8文字以上） ' pw
printf '%s' "$pw" | node --input-type=module -e 'import {readFileSync} from "node:fs"; import {passwordHash} from "./src/password.ts"; console.log(await passwordHash(readFileSync(0,"utf8")))'
unset pw
```

店主がD1コンソールで下記の架空の名前・メール（本人が受信できるものに変更）・ID・ハッシュを置き換え、空の台帳に1件だけ追加し監査を照合します。seed はローカル限定です。

```sql
INSERT INTO staff(email,role,display_name,login_id,password_hash)
SELECT 'owner@example.test','owner','架空 店長','demo.owner','REPLACE_WITH_HASH'
WHERE NOT EXISTS (SELECT 1 FROM staff);
INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
SELECT id,'bootstrap','staff',id,'ok' FROM staff WHERE changes()=1 AND login_id='demo.owner' AND role='owner';
```

### 2人目以降のスタッフ登録

オーナーが「設定」の「スタッフを追加」で名前・スタッフID・初期パスワード・役割を入力します。オーナーのメールは必須、スタッフは任意です。「案内文をコピー」でURL・ID・初期パスワードをまとめ、本人確認後に対面または個別の安全な経路で渡します。共有チャットには貼らず、渡したらクリップボードを消去します。初期パスワードの表示は追加・再設定直後だけです。初回ログイン後すぐに本人が「パスワード変更」で変更することを推奨します。

スタッフが忘れた場合はオーナーが本人確認後に一覧から再設定します。ID変更・パスワード再設定・無効化で全端末のアプリセッションが失効します。退職時は即時に無効化し、併用中のAccessも失効させます。役割変更や無効化を自分に対して行うことはできません。

「設定」の「スタッフ一覧」でオーナーは「無効化」と「削除」を選べます。削除は名前とIDを確認して実行し、取り消せません。自分自身と最後の有効なオーナーは削除できません。全端末のアプリセッションが失効し、名前と認証情報が消去されます。顧客・来店記録と監査ログは残ります。同じスタッフIDとメールで再登録しても、内部IDは新しくなります。

既存DBの更新では [影響・復旧とスタッフ運用](docs/operations.md) に従います。一般スタッフにD1・Cloudflare管理権限を与えません。

### 4. 実環境での受入試験（未実施）

Accessなしで各ホストの `/` にログイン画面だけが表示され、未認証の `/app.js`、`/api/v1/me`、顧客・来店・画像APIが401になることを確認します。無効スタッフでのログイン拒否、一般スタッフによるスタッフ管理・顧客削除の403、オーナーの操作を確認します。再設定時はJWTの署名・期限・発行元・専用AUD・メールと有効なオーナーの照合も試します。

別タブで入力中にログアウト、失効、戻る、スリープ復帰、別人ログインを試し、表示と入力が残らないことを確認します。タブ通知は同一オリジン内です。共有端末は利用ホストを一つに統一し、全タブを閉じてIdPからも退出してください。表示中は毎分と再表示時に台帳を再確認します。通信失敗・認証切れでは未保存入力も消えます。削除の確認・障害復旧と退職試験は [運用手順](docs/operations.md) を参照してください。

## 写真・手書き・テンプレート（0004）

初期状態は画像オフです。0004は画像を使わない店舗でも適用してください。ローカルで試すには、設定の作業用コピーで `wrangler.toml` 末尾の `[[r2_buckets]]`、`binding = "IMAGES"`、`bucket_name = "pixel-karte-images"` の3行をコメント解除し、`npm run dev -- --config wrangler.salon.toml` で起動します。実環境では店主承認後に店舗専用の非公開R2を指定します。公開URL、r2.dev、公開カスタムドメインは設定しません。画像は毎回スタッフ認証を通して返します。

- 撮影同意と保持期間を店舗で確認します。来店を保存後、履歴から撮影・ファイル選択で写真を最大5枚追加できます。小さな画像もブラウザで長辺最大1920px、品質0.85のJPEGに再変換し、元ファイルのEXIFや位置情報を引き継ぎません。画像は変換後1枚5,000,000バイトまでです。
- 写真をタップすると拡大して透明PNGの注釈を描けます。手書きメモは来店に1枚です。新規メモは白紙または店舗の下地を選べます。保存したPNGを再編集でき、元に戻せるのは編集中の筆跡です。クリア後は再度描いて保存します。共有テンプレートは全スタッフが追加・削除でき、最大10枚です。下地はメモに合成するので削除後も残ります。写真の差し替え・取り外し、注釈・メモの削除はオーナー限定です。
- 来店履歴の件数と容量には予約・消去待ちも含みます。合計9,000,000,000バイトを超える追加・差し替えを停止します。別バケット、バックアップ、リクエスト数などはこの集計の対象外で、請求が発生しない保証はありません。
- **`scripts/recovery.mjs` のバックアップにはR2の画像実体は含まれません。** D1の画像キー・サイズ・寸法・来店と注釈の関連は復元対象です。書込みを止めて同世代のR2実体とキー・ハッシュの一覧を店舗で別途暗号化保管してください。復元時は最新の削除台帳を適用し、残ったキーだけを隔離先に戻して照合します。実体が欠けた場合は画面に欠損表示が出ます。[消去と復旧の手順](docs/operations.md)も参照してください。

## API

共通接頭辞は `/api/v1` です。エージェント専用経路と署名検証付きWebhookを除き、GET以外には同一オリジンの Origin と `X-Karte: 1` が必要です。画像操作と候補削除以外の書込みと検索には application/json の本文を送ります。PUTで省略した0003の追加項目は旧クライアントとの互換のため保持します。従来の任意項目は省略すると空になります。PUTと削除確認には取得時の数値 version を含めます。JSON本文は原則40,000バイトまでです。下書き・要約は260,000バイト、来店は100,000バイトまでです。

| メソッド | パス | 用途 |
|---|---|---|
| POST | /login・/logout | ログイン・ログアウト |
| POST | /me/password | 本人の初期設定・現在のパスワードを確認して変更 |
| GET・POST | /staff | オーナー限定のスタッフ一覧・登録・変更・削除・紐付け解除 |
| POST | 顧客または来店の詳細パス + /delete-preview | オーナー限定の削除確認 |
| GET | /deletions | オーナー限定の消去未完了一覧 |
| POST | /deletions/:id/finish | オーナー限定の消去・再試行 |
| GET | /me | 現在のスタッフ |
| GET | /images | 店舗内の件数・バイト・上限・共有テンプレート |
| POST | /images?kind=photo&visit=1 | JPEG本体。template は visit 不要。memo と annotation はPNG、annotation は photo に写真IDを指定。更新時は replace に旧画像IDを指定 |
| GET・DELETE | /images/:id | スタッフ限定の画像取得・権限に応じた取り外し |
| GET・POST | /images/cleanup | オーナー限定の未消去件数・再試行 |
| GET・POST | /visit-options | 店舗共有候補の一覧・追加（kind は course または retail、label は名称） |
| DELETE | /visit-options/:id | 店舗共有候補の削除（全スタッフ可、来店履歴は保持） |
| GET・POST | /customers | 一覧・登録 |
| POST | /customers/search | 本文の q で氏名・かな・電話・メール・番号・旧コード・アレルギー内容を検索 |
| GET・PUT・DELETE | /customers/:id | 詳細・更新・削除 |
| GET・POST | /customers/:id/visits | 履歴・登録 |
| GET・PUT・DELETE | /customers/:id/visits/:visitId | 詳細・更新・削除 |
| POST | /customers/:id/visits/draft | 入力検証後に下書きを返す。来店は保存しない |

- 顧客は name が必須、kana、gender、birth_date、postal_code、phone、email、address、legacy_code、memo が任意です。allergy は unknown（初期値）・none・has から選び、has の場合は allergy_note が必須です。id は再利用しないカルテ番号です。
- 来店は visited_at（時差付きISO日時）のみ必須です。courses と retail_items は名称の配列（画面では1行1件）。旧 course のみでも登録できます。course_price と retail_price はそれぞれ合計額を整数の円で指定し、未入力は null、無料は 0 です。memo は任意です。UTCで保存し、UIでは端末の現地時刻を使います。
- 一覧・検索は ?page=1 から20件ずつ items と more を返します。来店は新しい順です。
- 更新と監査記録は同じD1バッチで確定します。閲覧・検索・下書き、削除権限の拒否や版競合も記録します。検索語・本文は記録しません。

## フェーズ1（0.3.0・0011）

「下書き」から未確認・承認済み・差し戻しを確認します。期限切れはオーナーのみ表示できます。来店・顧客メモには顧客が必須です。担当未指定の来店には承認者が入ります。要約は顧客詳細または新規来店から貼り付け、来店・顧客メモ・タスクごとに手直しして保存または反映します。要確認の印は項目ごとに修正・確認してください。未確認は30日で期限切れになり、状態確定から90日で原文・内容・理由を消去します。タスクの完了後1年で内容を消去します。処理は取得時に行います。

スタッフ用の下記APIは従来の認証・送信元確認を使います。

| メソッド | パス | 用途 |
|---|---|---|
| GET・POST | /drafts | status・page で50件ずつ一覧、または手入力で作成 |
| GET・POST | /drafts/:id | 詳細、または version と action（edit・approve・reject）を送信。差し戻し理由は reason |
| POST | /summary/preview・/summary/save・/summary/apply | text（最大20,000文字）の振り分け、選んだ kind と編集後の content、customer_id で保存・即反映 |
| GET・POST | /tasks | 未完了一覧（done=1 で完了分）、または text と任意の due_date・customer_id で追加 |
| PUT・POST・DELETE | /tasks/:id | version 付き編集・完了（action=complete）、作成者またはオーナーによる削除 |
| GET・POST・DELETE | /agent-tokens | オーナーのみ一覧・発行（name と expires_days、30・90・null、既定30日）。失効は末尾に /:id を指定 |

エージェント専用経路は Authorization の Bearer 認証を使い、スタッフのCookieや送信元ヘッダーは不要です。トークンの表示は発行時だけです。旧版の空scopeは利用できません。オーナーが設定から再発行し、不要なものは失効してください。

- `POST /agent/customers/search` に JSON の q を送ります。氏名・かな2文字以上または電話4桁以上で最大20件、1日200回までです。
- `POST /agent/drafts` は JSON で65,536バイト以内、1日100件までです。schema_version は 1、idempotency_key はトークンごとに一意の不透明な文字列を使います。応答は下書きの id です。同一内容の再送は同じ id、異なる内容は409を返します。日付の切替は日本時間です。
- `GET /agent/drafts/:id` は自分の投入分の id と status（pending・approved・rejected・expired）だけを返します。

投入例（架空）

```json
{"schema_version":1,"idempotency_key":"sample-001","kind":"visit","customer_id":null,"content":{"visited_at":"2026-12-18T10:00:00+09:00","counseling_values":{"concern":"[要確認] 架空の相談"},"review_fields":["visited_at"]}}
```

kind は visit（通常の来店項目、コースは courses 配列）、note（feature・preference・ng_note・memo への追記）、task（text、任意の due_date は YYYY-MM-DD）です。不確かな値は本文に `[要確認]` を付けるか、content.review_fields に項目名を列挙します。カウンセリングのキーには cv_ を前置します。金額は明示された整数だけを使います。アレルギー、薬剤名、配合を推測で補わず、記録の根拠は必ずスタッフが確認してください。

## フェーズ2（0.4.0・0012）

設定の「予約台帳」「顧客紐付け」は初期オンです。オフにすると対応する画面、API、下書きを停止し、保存済みデータを保持します。導入前に、店の予約をこの台帳に一本化できるか確認してください。LINEの受信・送信、外部システムからの定期取得、カレンダー同期は含みません。

- 業務 → 予約で当日または選択日から7日分を表示します。メニューの今日の件数は取消・無断キャンセルを除きます。開始前の仮予約があればメニューと予約項目に赤丸が付きます。
- 予約には顧客または新規客名を指定し、開始と終了または所要時間を入力します。画面は日本時間、保存はUTCです。同一担当の時間重複や新規客の電話一致は警告します。登録を続ける場合も顧客は自動選択されません。
- 仮予約を確認して確定し、「来店記録を作る」で日時・コース・担当を引き継ぎます。新規客は先に顧客を登録します。来店保存で来店済みになり、二重登録はできません。状態だけを来店済みにすることもできます。取消・無断キャンセルは顧客詳細に残ります。終了した状態を戻すには理由を入力し、仮予約から再開します。
- 顧客詳細でスタッフが外部IDを追加・解除できます。システムごとに顧客と外部IDは一対一です。IDは空白・改行を含まない200文字以内です。外部IDは一覧で伏せ字にし、CSVには含めません。

スタッフAPIは `GET /reservations?date=YYYY-MM-DD&days=1`（週は7）、`POST /reservations`、`GET・PUT /reservations/:id` です。書込み時の `preview:true` で警告のみ取得できます。顧客・来店の新規登録には `reservation_id` と `reservation_version` を併記します。紐付けは `GET /customer_links?customer_id=番号`、`POST /customer_links`、`DELETE /customer_links/:id` です。

### エージェント用APIの追加

既存トークンの権限と日本時間の日次枠を共有します。以下の例はすべて架空です。

- `POST /agent/customers/lookup` に `{"source_system":"line","external_id":"fake-account"}` を送ると、`customer_id` と `karte_number`（このアプリでは同じ番号）または `{"linked":false}` を返します。通常検索と合わせて1日200回です。監査には外部IDを残しません。
- `POST /agent/drafts` の `kind:"link"` は対象の `customer_id` と、上記2項目に個人情報のない短い根拠 `evidence` を加えた `content` を指定します。スタッフ承認時に競合があれば登録を止めます。
- 予約・変更・取消・紐付け提案は他の下書きと合わせて1日100件です。変更ごとに新しい冪等キーを使い、同じ操作の再送時のみ同じキーを使います。

`POST /agent/drafts` への予約投入例

```json
{
  "schema_version": 1,
  "kind": "reservation",
  "idempotency_key": "sample-booking-001",
  "content": {
    "source_system": "sample",
    "external_id": "fake-booking",
    "customer_system": "line",
    "customer_external_id": "fake-account",
    "starts_at": "2027-01-10T10:00+09:00",
    "ends_at": "2027-01-10T11:00+09:00",
    "courses": ["架空コース"]
  }
}
```

予約の照合には `source_system` と `external_id` を使います。顧客の照合には `customer_system`（省略時は予約と同じシステム）と `customer_external_id` を使います。登録済みの紐付けがあれば仮予約になります。特定できなければスタッフが下書きで顧客を選んで承認した後に仮予約になります。顧客番号や名前・電話の一致だけでは紐付けません。

変更は同じ予約の識別子と更新後の予約内容を送ります。日時変更、または確定済みのコース・担当・メモの変更では、元の予約を取消として残し、変更分を仮予約にします。取消時の `content` は `{"source_system":"sample","external_id":"fake-booking","action":"cancel"}` です。未承認の予約下書きがあれば旧版の承認も停止します。

応答の `id` は受付番号です。台帳登録後は `reservation_id` も返します。下書きの承認後は `GET /agent/drafts/:id` で予約番号を確認できます。`GET /agent/reservations/:id` は投入したトークン本人に予約番号と状態だけを返します。台帳一覧は取得できません。

## 実データ導入前の残作業

実際の認証構成での上記試験、店主による権限・保持期間の承認、独立媒体でのバックアップと隔離復元・削除再適用、オーナー限定の削除と期限切れ・変更時の拒否を実証するまで導入不可です。[移行方針と段階別の範囲](docs/migration.md) と [公開条件](SECURITY.md) も参照してください。エージェントが登録できるのは下書きと未確認の仮予約までです。外部モデルやMCPへスタッフ資格を渡さず、自動確定を認めません。

## フェーズ3（0.5.0・0013）

LINE連携と来店後フォローは初期オフです。[店舗別セットアップ](docs/line-setup.md)、[運用エージェントの手順](docs/line-agent.md)、[移行と切戻し](docs/operations.md)を参照してください。送信はスタッフが承認した指示だけを店舗エージェントが取得して行います。

## LINE連携ブリッジ（0.7.0・本体スキーマ0015）

顧客画面の「LINEと紐付ける」で未紐付けの友だちを追加の新しい順に50件ずつ表示します。「もっと見る」で続き、名前の絞り込みで全候補を確認できます。表示名やアイコンだけで判断せず、ご本人に確認してから選択・確定してください。スタッフが画面で選んだ場合だけ即時登録します。予約・フォーム等の提案は引き続き下書きで承認します。

`POST /line/search` は本文の `search`（省略可）と `offset`（初回0）を受け、`items` と `nextOffset`（末尾はnull）を返します。`POST /line/link` に候補の4項目と `customer_id`、絞り込み語を送り、再照合します。409なら一覧を取り直してください。オーナー・スタッフとも「紐付けを解除」（`DELETE /customer_links/:id`）で解除できます。LINEオフ時は操作できませんが、紐付け時の表示名は残ります。

[ブリッジの設定と切り戻し](bridge/README.md)を参照してください。店舗ごとの別Workerと専用D1を使います。LINE連携とフォローの初期値はオフです。外部APIの未確認部分はモックで試験しています。実環境への切り替え前に、隔離環境で契約と権限を照合してください。
