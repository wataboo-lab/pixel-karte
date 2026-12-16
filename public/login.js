const form = document.querySelector("form");
form.onsubmit = async event => {
  event.preventDefault();
  const error = form.querySelector("p"), button = form.querySelector("button");
  button.disabled = true;
  error.textContent = "";
  try {
    const response = await fetch("/api/v1/login",{method:"POST",redirect:"error",
      headers:{"Content-Type":"application/json","X-Karte":"1"},
      body:JSON.stringify(Object.fromEntries(new FormData(form)))});
    if (response.ok) {
      // A new account in this browser must not inherit another tab's editor.
      try {
        const channel = new BroadcastChannel("karte-lock");
        channel.postMessage("lock");
        channel.close();
      } catch { /* BroadcastChannel unavailable */ }
      try { localStorage.setItem("karte-lock",crypto.randomUUID()); } catch { /* storage disabled */ }
      location.replace("/");
    }
    else error.textContent = (await response.json()).error;
  } catch { error.textContent = "通信を確認して再試行してください。"; }
  finally { form.elements.password.value = ""; button.disabled = false; }
};
