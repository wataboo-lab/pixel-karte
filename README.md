# Pixelカルテ

小規模な美容サロン向けの電子カルテです。お客様ごとに前回の施術や好みを見返し、今回の記録と次回の提案を残せます。

**Pixelカルテの月額利用料はなく、顧客の登録件数にも上限を設けていません。** 1サロンにつき専用のCloudflareアカウントを1つ用意し、店舗自身がカルテを保管・管理します。開発元にはカルテを読む権限も全店舗共通の管理者権限もありません。

AIエージェントに導入作業や日々の下書き作成を頼めます。設定や費用はオーナーが承認し、カルテへの反映はスタッフが内容を確認して決めます。

**v0.7.0** ／ データベースのスキーマ（構造の版）15 ／ [変更履歴](CHANGELOG.md)

## できること

| 業務 | 主な機能 |
|---|---|
| 接客・施術 | 顧客と来店記録の登録・検索、前回内容のコピー、次回提案、NG・好み、カウンセリング項目、担当・指名・来店経路の記録 |
| 写真・手書き（任意） | 来店1回につき写真を最大5枚、写真への注釈、手書きメモ |
| 振り返り | ご無沙汰・誕生月などのリスト、簡易売上集計 |
| データの受け渡し | オーナーによる顧客のCSV（表形式のファイル）取り込み・書き出し、来店記録のCSV書き出し |
| 下書き | 要約の貼り付け、来店記録・顧客メモ・タスクの下書き保存、承認・差し戻し。エージェント用API（外部ツールから操作する窓口）からも投入可能 |
| 予約台帳 | 仮予約の確認・確定、変更・取消、予約から来店記録を作成 |
| LINE連携（任意） | 友だち候補一覧からの紐付け、予約取り込み、フォーム回答の下書き化。**来店後フォロー送信は試験中・初期オフ** |

**カルテ単体 → 予約台帳 → LINE連携** の順で始められます。予約台帳と顧客紐付けは初期オンです。使わない間はオーナーが設定でオフにできます。写真とLINE連携は初期オフです。

## 費用

カルテ単体はCloudflareのWorkers（アプリを動かすサービス）とD1（データベース）の無料枠内で運用できます。処理量や保存容量には各サービスの制限があります。

写真用のR2（画像の保存先）は月10GBまで無料で、Pixelカルテは画像容量が9GBに達すると新規保存を止めるため、通常は無料枠内で使えます。LINE連携を追加する場合などは、構成や利用量によってWorkers有料プラン（月額5米ドル程度から）やLINEのメッセージ通数に応じた料金が別途かかる場合があります。導入前に各社の料金を確認してください。

[Workersの料金](https://developers.cloudflare.com/workers/platform/pricing/) ・ [D1の料金](https://developers.cloudflare.com/d1/platform/pricing/) ・ [R2の料金](https://developers.cloudflare.com/r2/pricing/) ・ [LINE公式アカウントの料金](https://www.lycbiz.com/jp/service/line-official-account/plan/)

## AIエージェントに頼むとき

取得したリポジトリで、次のように依頼できます。鍵やパスワード、実際のお客様の情報をチャットに貼らないでください。

> **導入時**　[AGENTS.md](AGENTS.md)、README、[運用・復旧手順](docs/operations.md)、[セキュリティ方針](SECURITY.md)を読んで、まずカルテ単体の導入を手伝ってください。作成先、費用、既存データへの影響、戻し方を説明し、私が承認してから作業してください。最後に架空データで権限を確認してください。

> **運用時**　AGENTS.mdと[エージェント用APIの仕様](docs/reference.md)を読み、店舗が許可した運用専用の資格だけを使ってください。要約を来店記録・顧客メモ・タスクの下書きに分け、不明点は要確認とし、スタッフの確認を待ってください。

導入は以下の手動手順をエージェントが補助します。運用時にCloudflareの管理権限は渡しません。エージェントが登録できるのは下書きと未確認の仮予約までです。

## 手元のパソコンで試す

Node.js 24系と付属のnpm（開発ツールの管理に使用）を用意します。取得したフォルダーの直下でBashから以下を実行します。WranglerはCloudflareの操作ツール、workerdはアプリを手元で動かすプログラムです。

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

端末の日付と日本の日付が異なる時間帯は、前回コピーの画面テストで日付が一致しないことがあります。Bashで日本時間を指定して確認するには `TZ=Asia/Tokyo npm test` を使います。

[ローカル画面](http://127.0.0.1:8787/)を開きます。`npm run seed` は架空のスタッフを入れるため、**架空データ専用のローカルDBでのみ**実行します。外部公開やトンネル転送はしないでください。停止は Ctrl+C です。

`.dev.vars` の `DEV_USER_EMAIL` で開発用スタッフを切り替えられます。ログアウトして設定を変え、サーバーを再起動します。[役割ごとの試験と起動時のトラブル対処](docs/reference.md)も参照してください。

## 新しい店舗に導入する

店舗専用のCloudflareアカウント、オーナー本人が受信できるメール、Node.js 24系、npm、Bashを用意します。既存店舗の更新や移行では、先に[運用・復旧手順](docs/operations.md)と[移行方針](docs/migration.md)を確認してください。

### 1. 作成先と費用を確認する

店舗管理の作業用フォルダーで、オーナーが次を実行します。

```sh
npm ci --include=optional
npx wrangler login
npx wrangler whoami
cp -n wrangler.toml wrangler.salon.toml
```

Cloudflare管理画面とアカウントIDを照合し、契約プラン、既存のWorker（配備済みアプリ）、公開先、D1、認証設定を確認します。別アカウントを指定する環境変数は外します。既に店舗用設定がある場合は上書きせず、対象店舗を確認してください。

Gitの追跡対象外の `wrangler.salon.toml` だけを編集します。

- 最初のセクションより前に `account_id = "00000000000000000000000000000000"` を追加し、店舗のIDに置き換えます。`name` と `database_name` には未使用の名前を指定します。以下ではD1名を `pixel-karte-demo` とします。
- **カルテ単体で始める場合は、末尾の `[[services]]`、`binding = "BRIDGE"`、`service` の3行を外します。** 写真用の `[[r2_buckets]]` はコメントのままにします。
- `npx wrangler d1 list --config wrangler.salon.toml` でも作成先を確認します。名前の重複、既存データ、影響が不明な設定があれば停止します。作成先・変更内容・料金をオーナーが承認してから進めます。

### 2. オーナーのパスワード再設定を用意する

通常はスタッフIDとパスワードでログインします。Cloudflare Access（本人確認サービス）のメールコードはオーナーのパスワード再設定だけに使います。店舗のHTTPSの公開先を決め、`run_worker_first = true` と `preview_urls = false` を維持します。開発用の `DEV_USER_EMAIL` は配備しません。

1. Zero Trust → Integrations → Identity providers で [One-time PIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/) を追加します。
2. Access controls → Applications で [Self-hosted アプリ](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) を追加し、店舗ホストの **`/owner-reset` だけ**を指定します。`/`、`/login`、`/api/*` は対象外です。ログイン方法はOne-time PINのみ、AllowポリシーのEmailsには有効なオーナー本人の登録メールだけを指定します。
3. 店舗用Worker設定の `[vars]` に `ACCESS_ISSUER`（例 `https://example-team.cloudflareaccess.com`）と `OWNER_RESET_AUD`（専用アプリのApplication Audienceタグ）を設定します。`ACCESS_AUD` は未設定にします。

### 3. D1を作り、アプリを配備する

```sh
npx wrangler d1 create pixel-karte-demo --config wrangler.salon.toml
```

作成結果の `database_id` を店舗用設定の `binding = "DB"` の箇所に反映します。`DB` の定義は1つだけにします。対象が新しい空のD1であることを確認し、マイグレーション（データベースの構造を順に作る処理）を0015まで適用してからデプロイ（配備）します。

```sh
npx wrangler d1 migrations apply DB --remote --config wrangler.salon.toml
npx wrangler deploy --config wrangler.salon.toml
```

### 4. 初回オーナーを登録する

空台帳では業務APIを利用できません。最初のログイン者に権限を与えません。新規店舗では指定した店主だけが、隔離した店舗端末のBashで次のように初期パスワードを非表示で入力し、ハッシュ（パスワードの照合に使う値）を作ります。平文をSQL・引数・履歴に残さず、ハッシュも外部へ共有しません。

```sh
read -rs -p '初期パスワード（8文字以上） ' pw
printf '%s' "$pw" | node --input-type=module -e 'import {readFileSync} from "node:fs"; import {passwordHash} from "./src/password.ts"; console.log(await passwordHash(readFileSync(0,"utf8")))'
unset pw
```

店主がD1コンソールで下記の架空の名前・メール（本人が受信できるものに変更）・ID・ハッシュを置き換え、空の台帳に1件だけ追加します。IDはSQL内の2か所を同じ値にし、2文を続けて実行して監査記録も確認します。seed はローカル限定です。

```sql
INSERT INTO staff(email,role,display_name,login_id,password_hash)
SELECT 'owner@example.test','owner','架空 店長','demo.owner','REPLACE_WITH_HASH'
WHERE NOT EXISTS (SELECT 1 FROM staff);
INSERT INTO audit_events(actor_id,action,target_type,target_id,result)
SELECT id,'bootstrap','staff',id,'ok' FROM staff WHERE changes()=1 AND login_id='demo.owner' AND role='owner';
```

店舗の `/login` からログインして「設定」を開きます。スタッフIDは半角英数字と `- _ .` の3〜32文字で、大文字・小文字を区別しません。パスワードは8文字以上で使い回さないでください。ログインの有効期間は最長30日です。共有端末では離席時にロックし、交代時にはログアウトしてください。

### 5. スタッフを追加する

オーナーが「設定」の「スタッフを追加」で名前・スタッフID・初期パスワード・役割を入力します。オーナーのメールは必須、スタッフは任意です。「案内文をコピー」でURL・ID・初期パスワードをまとめ、本人確認後に対面または個別の安全な経路で渡します。共有チャットには貼らず、渡したらクリップボードを消去します。初期パスワードの表示は追加・再設定直後だけです。初回ログイン後すぐに本人が「パスワード変更」で変更することを推奨します。

スタッフが忘れた場合はオーナーが本人確認後に一覧から再設定します。ID変更・パスワード再設定・無効化で全端末のアプリセッションが失効します。退職時は即時に無効化し、併用中のAccessも失効させます。役割変更や無効化を自分に対して行うことはできません。

「設定」の「スタッフ一覧」でオーナーは「無効化」と「削除」を選べます。削除は名前とIDを確認して実行し、取り消せません。自分自身と最後の有効なオーナーは削除できません。全端末のアプリセッションが失効し、名前と認証情報が消去されます。顧客・来店記録と監査ログは残ります。同じスタッフIDとメールで再登録しても、内部IDは新しくなります。

### 6. 実データを入れる前に

別アカウントへの導入試験と復元試験は、今回の公開時点で未実施です。店舗の環境で、次を確認してください。

- 架空データでログインとオーナーのメールコードによる再設定を試します。未ログイン・無効スタッフのアクセス、一般スタッフによる顧客削除・スタッフ管理が拒否されることを確認します。[受入試験の詳細](docs/reference.md)
- オーナーが共有範囲と保存期間を決めます。店舗で暗号化バックアップを別媒体に取り、隔離先で復元し、削除済みデータや失効済みの権限が戻らないことを確認します。[バックアップと復旧](docs/operations.md)

## 任意のオプション

### 写真・手書き

撮影同意と保存期間を確認し、店舗専用の非公開R2を用意します。店舗用設定で `[[r2_buckets]]` とその下の2行を有効にし、`IMAGES` に店舗のバケット（保存領域）を指定して再配備します。公開URLは作りません。**D1のバックアップには画像本体が含まれません。** 同じ時点のR2の画像も別途保管します。[画像の上限と復旧時の注意](docs/reference.md)

### LINE連携

[LINE連携の店舗別セットアップ](docs/line-setup.md)に沿って、店舗専用のブリッジWorker（連携を仲介するアプリ）とL Harness（LINE連携先）を接続します。友だち候補は本人に確認してから選びます。従来の直接連携と併用しないでください。来店後フォロー送信は**試験中・初期オフ**で、送信にはスタッフの承認が必要です。

## 免責・ライセンス・セキュリティ

Pixelカルテは[MITライセンス](LICENSE)に基づき無保証で提供します。データ管理とバックアップは店舗の責任です。記録やAIの提案は、医療上の判断や薬剤の選定・配合に関する専門的判断を代替しません。

脆弱性は[セキュリティ方針](SECURITY.md)に従い、GitHub Security Advisoriesから非公開で報告してください。公開Issueに秘密情報や実データを書かないでください。

Copyright (c) 2026 Pixel Style Beauty
