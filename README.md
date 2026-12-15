# Pixelカルテ | 段階1・テキスト版

1サロンにつき専用のCloudflareアカウント、Worker、D1を1つずつ使用します。日本語UIとAPIは同一オリジンです。実行時依存はAccessのJWT検証に使う jose のみです。画像、課金、顧客数制限、開発元向けの権限はありません。

## ローカルで試す

Node.js 24系とnpmを使用します。以下はローカルDBだけを使います。実データは入力しないでください。

```sh
npm ci
cp .env.example .dev.vars
npm run migrate
npm run seed
npm run check
npm test
npm run dev
```

http://127.0.0.1:8787/ を開きます。ローカル状態は .wrangler/ に保存されます。開発用メールはHTTPの localhost と 127.0.0.1 のみで有効です。外部公開やトンネル転送はしないでください。変更後は開発サーバーを再起動します。

| .dev.vars の DEV_USER_EMAIL | 結果 |
|---|---|
| owner@example.test | 閲覧・登録・編集・削除 |
| staff@example.test | 閲覧・登録・編集 |
| inactive@example.test または未登録 | 403 |
| 未設定でAccess認証なし | 401 |

1. オーナーで架空の顧客を登録し、フリガナを「テスト」にして「てすと」で検索します。来店を登録し、編集後も再読み込みで反映されるか確認します。
2. スタッフに切り替え、同じ記録が見え、削除ボタンが出ないことを確認します。別タブから同じ版を編集すると後の保存は409になります。
3. オーナーに戻して来店や顧客を削除します。顧客を削除すると配下の来店も同時に消えます。監査記録は以下で確認できます。

```sh
npx wrangler d1 execute DB --local --command "SELECT * FROM audit_events ORDER BY id DESC LIMIT 20"
```

npm test はメモリ上のSQLiteと模擬公開鍵を使い、Workerの認証・権限・検索・競合・監査などを検証します。Accessのログアウトは本番の /cdn-cgi/access/logout を利用します。ローカルでは開発用メールが有効な間、再読み込みでその職員になります。

## サロンでの設定手順（実環境用）

以下は店舗管理者が導入時に行う作業です。専用アカウントにログインし、対象を確認してください。実設定は配布用ファイルと分離し、台帳SQLも非公開で管理します。

### 1. D1を作成

```sh
cp wrangler.toml wrangler.salon.toml
npx wrangler d1 create pixel-karte --config wrangler.salon.toml
```

作成結果の database_id を wrangler.salon.toml のダミー値と置き換えます。バインディング名は DB です。CLIが設定を追記した場合は重複をなくします。

### 2. マイグレーションと職員登録

```sh
npx wrangler d1 migrations apply DB --remote --config wrangler.salon.toml
```

店舗のD1コンソールで、以下の架空例を店舗の職員に置き換えて登録します。最初のオーナーを事前指定し、テスト用のseedは実行しません。

```sql
INSERT INTO staff(email,role,display_name) VALUES ('manager@example.test','owner','架空 店長');
INSERT INTO staff(email,role,display_name) VALUES ('member@example.test','staff','架空 担当');
```

退職時は対象の staff.active を 0 に更新し、Access許可を外してセッションも失効させます。職員IDは監査用に保持します。

### 3. Accessを先に設定

- `workers.dev` で運用できます。独自ドメインは任意です。`workers_dev = true`、`preview_urls = false` のままにします。
- [Cloudflare AccessをWorker単位で設定](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)すると、`workers.dev` の全経路と、追加した独自ドメインの全経路を保護できます。個別の職員メールのみ許可し、Bypassは作りません。IdPと多要素認証を設定します。
- wrangler.salon.toml の ACCESS_ISSUER をチームの発行元URL（末尾のスラッシュなし）、ACCESS_AUD を当該アプリのAudienceタグに変更します。DEV_USER_EMAIL は配備しません。
- 独自ドメインを使う場合のみ、同ファイルの最初のセクションより前に次の行を追加し、ホスト名を店舗管理のCloudflareゾーン内の専用ホスト名に置き換えます。

```toml
routes = [{ pattern = "karte.example.test", custom_domain = true }]
```

Workerは静的ファイルも含めて [Access JWT](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) の署名・発行元・宛先・期限を検証し、メールが Cf-Access-Authenticated-User-Email と一致して有効な台帳にある場合だけ応答します。

### 4. デプロイと受入確認

```sh
npx wrangler deploy --config wrangler.salon.toml
```

架空データで画面・静的ファイル・APIの全経路について、未認証、無効職員、別店舗の資格、一般職員の削除を拒否することを確認します。ログアウト後に戻る操作や別タブで再取得できないことも確認します。共有端末は自動ロックを設定し、利用後に全タブを閉じます。外部ログに本文や個人情報を送らないでください。

## API

共通接頭辞は `/api/v1` です。GET以外には同一オリジンの Origin と application/json の本文が必要です。PUTは全項目の置換で、省略した任意項目は空になります。PUTとDELETEには取得時の数値 version を含めます。

| メソッド | パス | 用途 |
|---|---|---|
| GET | /me | 現在の職員 |
| GET・POST | /customers | 一覧・登録 |
| POST | /customers/search | 本文の q で氏名・かな・電話・メール・番号を検索 |
| GET・PUT・DELETE | /customers/:id | 詳細・更新・削除 |
| GET・POST | /customers/:id/visits | 履歴・登録 |
| GET・PUT・DELETE | /customers/:id/visits/:visitId | 詳細・更新・削除 |
| POST | /customers/:id/visits/draft | 入力検証後に下書きを返す。来店は保存しない |

- 顧客は name が必須、kana、phone、email、address、memo が任意です。id は再利用しないカルテ番号です。
- 来店は visited_at（時差付きISO日時）と course が必須、memo が任意です。UTCで保存し、UIでは端末の現地時刻を使います。
- 一覧・検索は ?page=1 から20件ずつ items と more を返します。来店は新しい順です。
- 更新と監査記録は同じD1バッチで確定します。閲覧・検索・下書き、削除権限の拒否や版競合も記録します。検索語・本文は記録しません。

## 実データ導入前の残作業

本段階の削除は確認後の物理削除です。削除前の再認証、バックアップと隔離復元、復元時の削除再適用、実環境でのAccess試験が済むまで架空データで運用してください。AI連携は下書きの形式確認までです。外部モデル呼び出し、委任、承認・確定フローはありません。AIに職員の認証情報を渡さないでください。
