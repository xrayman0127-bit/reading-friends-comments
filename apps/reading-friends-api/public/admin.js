(() => {
  const API = "";
  const loginPanel = document.querySelector("#login-panel");
  const appPanel = document.querySelector("#app-panel");
  const loginForm = document.querySelector("#login-form");
  const passwordInput = document.querySelector("#admin-password");
  const loginButton = document.querySelector("#login-button");
  const loginMessage = document.querySelector("#login-message");
  const appMessage = document.querySelector("#app-message");
  const list = document.querySelector("#comments-list");
  const statusFilter = document.querySelector("#status-filter");
  const refreshButton = document.querySelector("#refresh-button");
  const logoutButton = document.querySelector("#logout-button");
  let csrfToken = "";

  function message(target, text, kind) {
    target.textContent = text || "";
    target.style.color = kind === "error" ? "var(--danger)" : kind === "success" ? "var(--success)" : "var(--muted)";
  }

  async function api(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (csrfToken && options.method && options.method !== "GET") headers.set("X-CSRF-Token", csrfToken);
    const response = await fetch(API + path, { ...options, headers, credentials: "same-origin" });
    let data = {};
    try { data = await response.json(); } catch {}
    if (!response.ok) {
      const error = new Error(data.error || "تعذر تنفيذ الطلب.");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function button(text, className, action) {
    const element = document.createElement("button");
    element.type = "button";
    element.className = className;
    element.textContent = text;
    element.addEventListener("click", action);
    return element;
  }

  function renderComment(item) {
    const card = document.createElement("article");
    card.className = "comment";
    const meta = document.createElement("div");
    meta.className = "meta";
    const name = document.createElement("strong");
    name.className = "name";
    name.textContent = item.nickname || "قارئ";
    const date = document.createElement("time");
    const time = Number(item.created_at);
    if (Number.isFinite(time)) {
      date.dateTime = new Date(time).toISOString();
      date.textContent = new Date(time).toLocaleString("ar");
    }
    const path = document.createElement("span");
    path.className = "path";
    path.textContent = item.article_path || "";
    meta.append(name, date, path);

    const body = document.createElement("p");
    body.className = "body";
    body.textContent = item.body || "";
    card.append(meta, body);

    const actions = document.createElement("div");
    actions.className = "actions";
    if (item.status !== "approved") {
      actions.append(button("موافقة ونشر", "", () => moderate(item.id, "approved")));
    }
    if (item.status !== "rejected") {
      actions.append(button("رفض", "secondary", () => moderate(item.id, "rejected")));
    }
    actions.append(button("حذف نهائي", "danger", () => remove(item.id)));
    card.append(actions);
    return card;
  }

  async function loadQueue() {
    refreshButton.disabled = true;
    message(appMessage, "جارٍ تحميل التعليقات…");
    try {
      const data = await api("/api/admin/comments?status=" + encodeURIComponent(statusFilter.value));
      csrfToken = data.csrf || csrfToken;
      list.replaceChildren();
      const comments = Array.isArray(data.comments) ? data.comments : [];
      if (!comments.length) {
        const empty = document.createElement("p");
        empty.className = "empty";
        empty.textContent = "لا توجد تعليقات في هذا القسم حاليًا.";
        list.append(empty);
      } else {
        comments.forEach((item) => list.append(renderComment(item)));
      }
      message(appMessage, "عدد التعليقات المعروضة: " + comments.length, "success");
    } catch (error) {
      if (error.status === 401) showLogin();
      message(appMessage, error.message, "error");
    } finally {
      refreshButton.disabled = false;
    }
  }

  async function moderate(id, status) {
    try {
      await api("/api/admin/comments/" + encodeURIComponent(id), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status }),
      });
      message(appMessage, status === "approved" ? "تم نشر التعليق." : "تم رفض التعليق.", "success");
      await loadQueue();
    } catch (error) {
      message(appMessage, error.message, "error");
    }
  }

  async function remove(id) {
    if (!window.confirm("هل تريد حذف هذا التعليق نهائيًا؟")) return;
    try {
      await api("/api/admin/comments/" + encodeURIComponent(id), { method: "DELETE" });
      message(appMessage, "تم حذف التعليق.", "success");
      await loadQueue();
    } catch (error) {
      message(appMessage, error.message, "error");
    }
  }

  function showApp() {
    loginPanel.hidden = true;
    appPanel.hidden = false;
    loadQueue();
  }

  function showLogin() {
    csrfToken = "";
    appPanel.hidden = true;
    loginPanel.hidden = false;
    passwordInput.value = "";
  }

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!loginForm.reportValidity()) return;
    loginButton.disabled = true;
    message(loginMessage, "جارٍ التحقق…");
    try {
      const data = await api("/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: passwordInput.value }),
      });
      csrfToken = data.csrf;
      passwordInput.value = "";
      message(loginMessage, "تم تسجيل الدخول.", "success");
      showApp();
    } catch (error) {
      message(loginMessage, error.message, "error");
    } finally {
      loginButton.disabled = false;
    }
  });

  refreshButton.addEventListener("click", loadQueue);
  statusFilter.addEventListener("change", loadQueue);
  logoutButton.addEventListener("click", async () => {
    try {
      await api("/api/admin/logout", { method: "POST" });
      message(loginMessage, "تم تسجيل الخروج.", "success");
    } catch (error) {
      message(loginMessage, error.message, "error");
    }
    showLogin();
  });

  loadQueue().then(() => {
    if (!appPanel.hidden) return;
    // A valid session is identified by a successful moderation-list response.
  });
  // The initial request is deliberately made before exposing the login form:
  // an existing valid session opens the moderation queue without another login.
  api("/api/admin/comments?status=pending")
    .then((data) => {
      csrfToken = data.csrf || "";
      showApp();
    })
    .catch(() => showLogin());
})();
