const form = document.querySelector("form");
form.onsubmit = async event => {
  event.preventDefault();
  const error = form.querySelector("p"), button = form.querySelector("button");
  button.disabled = true;
  error.textContent = "";
  try {
    const data = Object.fromEntries(new FormData(form));
    const reset = !!form.elements.confirmation;
    if (reset && data.password !== data.confirmation) {
      error.textContent = "パスワードが一致しません。";
      return;
    }
    delete data.confirmation;
    const response = await fetch(form.action,{method:"POST",redirect:"error",
      headers:{"Content-Type":"application/json","X-Karte":"1"},
      body:JSON.stringify(data)});
    if (response.ok) {
      // A new account in this browser must not inherit another tab's editor.
      try {
        const channel = new BroadcastChannel("karte-lock");
        channel.postMessage("lock");
        channel.close();
      } catch { /* BroadcastChannel unavailable */ }
      try { localStorage.setItem("karte-lock",crypto.randomUUID()); } catch { /* storage disabled */ }
      if (reset) {
        const message = document.createElement("p");
        message.textContent = "再設定しました。新しいパスワードでログインしてください。";
        const logout = document.createElement("a");
        logout.href = "/cdn-cgi/access/logout";
        logout.textContent = "本人確認を終了する（共有端末では必ず実行）";
        form.replaceWith(message,logout);
      } else location.replace("/");
    }
    else error.textContent = (await response.json()).error;
  } catch { error.textContent = "通信を確認して再試行してください。"; }
  finally {
    form.elements.password.value = "";
    if (form.elements.confirmation) form.elements.confirmation.value = "";
    button.disabled = false;
  }
};
