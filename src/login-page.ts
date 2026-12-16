export function loginPage() {
  return new Response(`<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ログイン | Pixelカルテ</title>
<link rel="stylesheet" href="/login.css">
<script type="module" src="/login.js"></script>
<main>
  <strong><svg aria-hidden="true" width="24" height="30" viewBox="0 0 20 25" fill="currentColor"><path d="M0 0h15v5H5v8h10v4H5v8H0zM15 5h5v8h-5z"/></svg>Pixelカルテ</strong>
  <form method="post" action="/api/v1/login">
    <h1>ログイン</h1>
    <label>スタッフID<input name="login_id" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>
    <label>パスワード<input type="password" name="password" autocomplete="current-password" required></label>
    <p role="alert"></p>
    <button>ログイン</button>
  </form>
  <p>パスワードを忘れた場合は<br>オーナーに再設定を依頼してください。</p>
</main></html>`,{headers:{"Content-Type":"text/html; charset=utf-8"}});
}
