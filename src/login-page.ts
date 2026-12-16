function page(title:string, content:string, script=true) {
  return new Response(`<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} | Pixelカルテ</title>
<link rel="stylesheet" href="/login.css">
${script ? '<script type="module" src="/login.js"></script>' : ""}
<main>
  <strong><svg aria-hidden="true" width="24" height="30" viewBox="0 0 20 25" fill="currentColor"><path d="M0 0h15v5H5v8h10v4H5v8H0zM15 5h5v8h-5z"/></svg>Pixelカルテ</strong>
  ${content}
</main></html>`,{headers:{"Content-Type":"text/html; charset=utf-8"}});
}

export function loginPage(shopName:string) {
  const escaped = shopName.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
  return page("ログイン",`
  ${escaped ? `<div class="shop-name">${escaped}</div>` : ""}
  <form method="post" action="/api/v1/login">
    <h1>ログイン</h1>
    <label>スタッフID<input name="login_id" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>
    <label>パスワード<input type="password" name="password" autocomplete="current-password" required></label>
    <p role="alert"></p>
    <button>ログイン</button>
  </form>
  <p><a href="/owner-reset">オーナーでパスワードを忘れた方はこちら</a></p>
  <p>スタッフの方はオーナーに再設定を依頼してください。</p>`);
}

export function resetPage(denied:string|null) {
  return page("パスワード再設定",`
  ${denied ? `<p>${denied}</p>` : `<form method="post" action="/owner-reset">
    <h1>オーナーのパスワード再設定</h1>
    <label>新しいパスワード（8文字以上）<input type="password" name="password" autocomplete="new-password" minlength="8" required></label>
    <label>確認のためもう一度入力<input type="password" name="confirmation" autocomplete="new-password" required></label>
    <p>変更すると全端末からログアウトします。</p>
    <p role="alert"></p>
    <button>パスワードを再設定</button>
  </form>`}
  <p><a href="/login">ログイン画面に戻る</a></p>`,!denied);
}
