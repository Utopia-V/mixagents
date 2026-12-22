"use strict";

const $ = (selector) => document.querySelector(selector);
const token = location.hash.slice(1) || sessionStorage.getItem("broker");
if (location.hash) {
  history.replaceState(null, "", "/");
  sessionStorage.setItem("broker", token);
}
const pages = ["sessions", "routes", "keys"];
let page = pages[0],
  status = "",
  route = "";
let language = localStorage.getItem("language");
let dark =
  (localStorage.getItem("theme") ||
    (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark";
let config = { routes: [], keys: [], accessOptions: ["read-only"] },
  sessions = [],
  updated = 0;
let online = false,
  loading = false,
  warnings = [],
  opening = "";
const t = (en, zh) => (language === "zh" ? zh : en);
const active = (session) => ["running", "starting"].includes(session.status);
const escape = (input) =>
  String(input ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const paths = {
  sessions: "M3 5h18v13H3zM7 9l3 3-3 3m6 0h4",
  routes: "M5 3h5v5H5zM14 16h5v5h-5zM14 3h5v5h-5zM7.5 8v7q0 3.5 3.5 3.5h3M8 12h5q3.5 0 3.5-4",
  keys: "M12.5 12.5a6 6 0 1 0-2-2L3 18v3h4v-3h3v-3zM16 8h.01",
  folder: "M3 6q0-1 1-1h6l2 2h8q1 0 1 1v10q0 1-1 1H4q-1 0-1-1V6z",
  search: "M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0M15.5 15.5 21 21",
  refresh: "M20 4v6h-6M4 20v-6h6M5 9a7.5 7.5 0 0 1 13-2l2 3M4 14l2 3a7.5 7.5 0 0 0 13-2",
  plus: "M12 5v14M5 12h14",
  sun: "M16.5 12a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
  moon: "M20.8 14.5A9 9 0 0 1 9.5 3.2a9 9 0 1 0 11.3 11.3Z",
  close: "M6 6l12 12M18 6 6 18",
  info: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5M12 7.5v.1",
  copy: "M9 9h11v12H9zM5 16H4V3h11v2",
  edit: "m4 16 12-12a2.8 2.8 0 0 1 4 4L8 20l-5 1 1-5Zm10-10 4 4",
  delete: "M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  star: "M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.8 1-6.1-4.4-4.3 6.1-.9z",
  arrow: "M6 18 18 6M8 6h10v10",
  chevron: "m9 6 6 6-6 6",
};
const icon = (name, size = 17) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;

function label(target, text, html) {
  target.title = text;
  target.setAttribute("aria-label", text);
  target.innerHTML = html;
}

async function api(path, data) {
  const response = await fetch("/api/" + path, {
    method: data ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, ...(data ? { "Content-Type": "application/json" } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
    cache: "no-store",
    redirect: "error",
  });
  if (response.status === 401 || (response.status === 403 && !token))
    throw new Error(t("Reopen the link from MixAgents.", "请从 MixAgents 重新打开链接。"));
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || t("Request failed", "操作失败"));
  return result;
}
function message(error) {
  return error instanceof TypeError
    ? t("Connection lost. Check the local service.", "无法连接本机展示台，请检查启动窗口。")
    : error.message;
}
let toastTimer;
function toast(text) {
  clearTimeout(toastTimer);
  $("#toast").textContent = text;
  $("#toast").hidden = false;
  toastTimer = setTimeout(() => ($("#toast").hidden = true), 4500);
}
function iconButton(action, name, text, disabled = false) {
  return `<button type="button" data-action="${action}" title="${escape(text)}" aria-label="${escape(text)}" ${disabled ? "disabled" : ""}>${icon(name, 16)}</button>`;
}
const names = () => [t("Sessions", "子会话"), t("Routes", "方案"), t("API keys", "API 密钥")];
function routeDot(id) {
  const index = config.routes.findIndex((item) => item.id === id);
  const i = index < 0 ? [...id].reduce((v, c) => v + c.charCodeAt(0), 0) : index;
  return `<span class="route-dot color-${i % 6}"></span>`;
}
function frame() {
  document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
  document.documentElement.classList.toggle("dark", dark);
  const title = names()[pages.indexOf(page)];
  document.title = title + " · MixAgents";
  $("#crumb").innerHTML = "Broker " + icon("chevron", 14) + " <b>" + title + "</b>";
  $("h1").textContent = title;
  $("#nav").innerHTML = pages
    .map(
      (p, i) =>
        `<button data-page="${p}" aria-current="${p === page ? "page" : "false"}">${icon(p, 18)}${names()[i]}</button>`,
    )
    .join("");
  $("#searchbox span").innerHTML = icon("search", 16);
  $("#query").placeholder = [
    t("Find a session", "搜索会话、模型或目录"),
    t("Find a route", "搜索方案或模型"),
    t("Find a key alias", "搜索密钥名称或地址"),
  ][pages.indexOf(page)];
  $("#query").setAttribute("aria-label", $("#query").placeholder);
  label($("#lang"), t("简体中文", "English"), t("中", "EN"));
  label(
    $("#theme"),
    dark ? t("Light mode", "浅色模式") : t("Dark mode", "深色模式"),
    icon(dark ? "sun" : "moon"),
  );
  label($("#refresh"), t("Refresh", "刷新"), icon("refresh"));
  $("#actions").innerHTML =
    page === "sessions" || (page === "keys" && !config.writable)
      ? ""
      : `<button data-action="new" class="primary">${icon("plus")}${page === "keys" ? t("Add API key", "新增密钥") : t("New route", "新建方案")}</button>`;
  pageContent();
}
function switchPage(next, filter = "") {
  page = next;
  route = filter;
  status = "";
  $("#query").value = "";
  window.scrollTo(0, 0);
  frame();
}
function summary() {
  const counts = new Map(config.routes.map((item) => [item.id, 0]));
  for (const s of sessions) counts.set(s.route, (counts.get(s.route) || 0) + 1);
  const each = (
    id,
    text,
    count,
  ) => `<button data-route="${escape(id)}" aria-pressed="${route === id && page === "sessions"}">
    ${id ? routeDot(id) : '<span class="all-dot"></span>'}<span class="ellipsis">${escape(text)}</span><small>${count}</small></button>`;
  $("#route-filter").innerHTML = counts.size
    ? `<h3>${t("By route", "按方案筛选")}</h3>${each("", t("All routes", "全部方案"), sessions.length)}${[...counts].map(([k, n]) => each(k, k, n)).join("")}`
    : "";
  $("aside").classList.toggle("connected", online);
  $("#connection").textContent = online
    ? t("Local service connected", "本机服务已连接")
    : loading
      ? t("Connecting…", "正在连接…")
      : t("Disconnected", "连接已断开");
  $("#sync").textContent = updated
    ? t("Synced ", "同步于 ") + new Date(updated).toLocaleTimeString("en-GB")
    : "";
}
const statuses = () => ({
  running: t("Active", "活跃"),
  starting: t("Starting", "启动中"),
  completed: t("Completed", "已完成"),
  interrupted: t("Stopped", "已中断"),
  failed: t("Failed", "失败"),
  unknown: t("Unknown", "未知"),
  stored: t("Saved", "已保存"),
  environment: t("Environment", "环境变量"),
  missing: t("Missing", "未配置"),
});
function badge(key) {
  const title = statuses()[key] || statuses().unknown;
  const cls =
    active({ status: key }) || key === "stored"
      ? "good"
      : key === "failed"
        ? "bad"
        : ["interrupted", "unknown", "missing"].includes(key)
          ? "warn"
          : "";
  return `<span class="badge ${cls}"><i class="dot"></i>${title}</span>`;
}
function time(ms) {
  if (!ms) return "—";
  const date = new Date(ms);
  const timestamp = date.toLocaleString(language === "zh" ? "zh-CN" : "en-GB", { hour12: false });
  const clock = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const day =
    date.toDateString() === new Date().toDateString() ? "" : date.getMonth() + 1 + "/" + date.getDate() + " ";
  return `<time title="${escape(timestamp)}">${day}${clock}</time>`;
}
const line = (title, text = title) =>
  `<span class="ellipsis" title="${escape(title)}">${escape(text)}</span>`;
function sessionRow(s) {
  const missing = t(
    "Original folder unavailable. Opens read-only in an empty folder.",
    "原目录已不存在，将在空目录中只读打开。",
  );
  const folder = s.cwd.split(/[\\/]/).filter(Boolean).at(-1) || s.cwd;
  const caption = s.cwdMissing ? missing : s.cwd;
  const pending = opening === s.agentId;
  const action = pending ? t("Opening…", "打开中…") : t("Open terminal", "在终端打开");
  const title = s.title || s.agentId.split(":").at(-1);
  const tip = active(s)
    ? t("Codex shows a snapshot while the thread is in use.", "会话仍被占用时，Codex 将显示只读快照。")
    : t("Open in native Codex", "用原生 Codex 打开");
  return `<article class="row session" data-id="${escape(s.agentId)}">
    <div class="cell"><strong>${line(title)}</strong><small title="${escape(caption)}">${icon("folder", 14)}${line(caption, folder)}${s.cwdMissing ? `<span class="missing">${t("Read-only fallback", "目录已移除")}</span>` : ""}</small></div>
    <div class="cell route"><b>${routeDot(s.route)}${line(s.route)}</b><small>${line(s.model)}</small></div>
    <div>${badge(s.status)}</div><div>${time(s.updatedAt)}</div>
    <div class="tools"><button title="${tip}" class="open" data-action="open" ${pending || ["unknown", "not_found"].includes(s.status) ? "disabled" : ""}>${icon("sessions", 16)}${action}</button></div></article>`;
}
function routeRow(r) {
  const main = r.id === config.defaultRoute;
  const keys = [...new Set([r.envKey, ...Object.values(r.envHttpHeaders)].filter(Boolean))];
  const unavailable = keys.some(
    (name) => !config.keys.some((k) => k.name === name && k.source !== "missing"),
  );
  return `<article class="row route-row" data-id="${escape(r.id)}">
    <div class="cell"><strong>${routeDot(r.id)}${line(r.id)}${main ? `<span class="primary-tag">${t("Default", "默认")}</span>` : ""}</strong><small>${line(r.providerName || r.provider)}</small></div>
    <div class="cell"><b>${line(r.model)}</b><small>${line(r.baseUrl)}</small></div>
    <div class="cell"><b>${escape(r.reasoningEffort || t("Default", "默认"))}</b><small>${escape(r.maxAccess)}</small></div>
    <div class="cell"><b class="mono">${line(keys.join(", ") || "—")}</b>${unavailable ? badge("missing") : ""}</div>
    <div class="tools">${iconButton("default", "star", t("Set default", "设为默认"), main)}${iconButton("edit", "edit", t("Edit", "编辑"))}${iconButton("copy", "copy", t("Duplicate", "复制"))}${iconButton("remove", "delete", t("Delete", "删除"), config.routes.length <= 1)}</div>
    </article>`;
}
function keyRow(k) {
  const bound = k.routes.length > 0;
  return `<article class="row key-row" data-id="${escape(k.name)}">
    <div class="cell"><strong class="mono">${line(k.name)}</strong><small>${line(k.baseUrl)}</small></div>
    <div>${badge(k.source)}</div>
    <div class="links">${k.routes.map((id) => `<button data-route="${escape(id)}">${routeDot(id)}${escape(id)}</button>`).join("") || t("Unbound", "未绑定")}</div>
    <div class="tools">${config.writable ? `<button data-action="edit">${icon("edit", 15)}${k.source === "stored" ? t("Replace", "更新") : t("Save locally", "本地保存")}</button>${iconButton("remove", "delete", bound ? t("Unbind first", "请先解除方案绑定") : t("Delete", "删除"), bound || k.source !== "stored")}` : ""}</div>
    </article>`;
}
function updateHTML(el, html) {
  if (el.rendered !== html) {
    const focused = document.activeElement;
    const inList = el.contains(focused);
    const id = focused.closest("[data-id]")?.dataset.id;
    const field = ["action", "filter", "route"].find((k) => focused.dataset[k] !== undefined);
    el.innerHTML = html;
    el.rendered = html;
    if (inList && field)
      Array.from(el.querySelectorAll("button"))
        .find((b) => b.dataset[field] === focused.dataset[field] && b.closest("[data-id]")?.dataset.id === id)
        ?.focus({ preventScroll: true });
  }
}
function pageContent() {
  summary();
  const sessionPage = page === "sessions";
  const source = sessionPage ? sessions.filter((s) => !route || s.route === route) : config[page];
  const filters = [
    ["", t("All", "全部"), () => true],
    ["active", t("Active", "活跃"), active],
    ["done", t("Completed", "已完成"), (s) => s.status === "completed"],
    ["other", t("Other", "其他"), (s) => !active(s) && s.status !== "completed"],
  ];
  const tab = filters.find(([id]) => id === status);
  updateHTML(
    $("#filters"),
    sessionPage
      ? filters
          .map(
            ([id, title, test]) =>
              `<button data-filter="${id}" aria-pressed="${id === status}">${title} <span>${source.filter(test).length}</span></button>`,
          )
          .join("")
      : `<b>${source.length} ${page === "routes" ? t("routes", "个方案") : t("keys", "个密钥")}</b>`,
  );
  const search = $("#query").value.trim().toLowerCase();
  const rows = source.filter(
    (item) => (!sessionPage || tab[2](item)) && Object.values(item).join(" ").toLowerCase().includes(search),
  );
  const titles = [
    [
      t("Session / workspace", "会话 / 工作目录"),
      t("Route / model", "方案 / 模型"),
      t("Status", "状态"),
      t("Updated", "最近更新"),
      "",
    ],
    [
      t("Route", "方案"),
      t("Model / endpoint", "模型 / 接口"),
      t("Reasoning / access", "推理 / 权限"),
      t("Key alias", "密钥名称"),
      "",
    ],
    [t("Alias / endpoint", "名称 / 绑定地址"), t("Source", "来源"), t("Linked routes", "关联方案"), ""],
  ][pages.indexOf(page)];
  const kind = ["session", "route-row", "key-row"][pages.indexOf(page)];
  let empty =
    search || status || route ? t("No matches", "没有符合条件的记录") : t("No records yet", "暂无记录");
  if (loading && !updated) empty = t("Loading…", "加载中…");
  else if (sessionPage && !sessions.length)
    empty = t("No Broker sessions yet", "还没有通过 Broker 创建的子会话");
  const html =
    `<div class="head row ${kind}">${titles.map((x) => `<span>${x}</span>`).join("")}</div>` +
    (rows.length
      ? rows.map(sessionPage ? sessionRow : page === "routes" ? routeRow : keyRow).join("")
      : `<div class="empty">${icon(page, 30)}${empty}</div>`);
  updateHTML($("#list"), html);
  const notes = [
    t(
      "Opens in Codex CLI. While another process owns the session, Codex shows a read-only snapshot. Press R after release.",
      "使用原生 Codex CLI 打开。会话被占用时显示只读快照，原进程释放后按 R 可继续。",
    ),
    t(
      "Changes apply after restarting Broker. Existing sessions keep their original settings.",
      "修改后重启 Broker 生效。已有会话保留创建时的配置。",
    ),
    config.writable
      ? t(
          "Values are never shown. Unbind a key from every route before deleting it.",
          "密钥原文不会显示。删除前请先解除所有方案绑定。",
        )
      : t(
          "Your launcher manages key values. Change bindings in Routes.",
          "密钥值由启动器管理。可以在方案里更改绑定。",
        ),
  ];
  $("#hint").innerHTML = icon("info", 15) + notes[pages.indexOf(page)];
}

const dialog = $("dialog"),
  form = $("#editor");
let operation;
function showDialog(title, body, caption, handler, destructive = false) {
  $("#dialog-title").textContent = title;
  $("#fields").innerHTML = body;
  $("#problem").hidden = true;
  $("#cancel").textContent = t("Cancel", "取消");
  label($("#close"), t("Close", "关闭"), icon("close"));
  $("#save").textContent = caption;
  $("#save").classList.toggle("danger", destructive);
  operation = handler;
  dialog.showModal();
  (destructive ? $("#cancel") : form.querySelector("input:not([readonly])") || $("#save")).focus();
}
const input = (name, label, value = "", opts = "", wide = false) =>
  `<label class="${wide ? "wide" : ""}">${label}<input name="${name}" value="${escape(value)}" ${opts}></label>`;
const select = (name, label, value, choices) =>
  `<label>${label}<select name="${name}">${choices.map((key) => `<option value="${key}" ${key === value ? "selected" : ""}>${key || t("Default", "默认")}</option>`).join("")}</select></label>`;
function editRoute(item, copy) {
  const r = item || {};
  const title = copy
    ? t("Duplicate route", "复制方案")
    : item
      ? t("Edit route", "编辑方案")
      : t("New route", "新建方案");
  const identifier = 'required maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9_\\-]*"';
  const content = [
    input("id", t("Route ID", "方案 ID"), copy ? "" : r.id, identifier),
    input("provider", t("Provider ID", "服务商 ID"), r.provider, identifier),
    input("model", t("Model ID", "模型 ID"), r.model, "required"),
    input("providerName", t("Display name", "服务商显示名称"), r.providerName),
    input(
      "baseUrl",
      t("Base URL", "接口基础地址"),
      r.baseUrl,
      'required type="url" placeholder="https://api.example.com/v1"',
      true,
    ),
    input(
      "envKey",
      t("Key alias only", "密钥名称（仅填名称）"),
      r.envKey,
      'list="aliases" placeholder="EXAMPLE_API_KEY"',
      true,
    ),
    `<datalist id="aliases">${config.keys.map((k) => `<option value="${escape(k.name)}"></option>`).join("")}</datalist>`,
    select("reasoningEffort", t("Reasoning", "推理强度"), r.reasoningEffort, [
      "",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]),
    select("maxAccess", t("Access policy", "权限策略"), r.maxAccess || "read-only", config.accessOptions),
    input("contextWindow", t("Context window", "上下文长度"), r.contextWindow, 'type="number" min="1"'),
    input("tags", t("Tags, comma separated", "标签（用英文逗号分隔）"), r.tags?.join(", ")),
    input("description", t("When to use this route", "适用任务"), r.description, "required", true),
  ].join("");
  showDialog(title, content, t("Save route", "保存方案"), (draft) =>
    api("routes", { action: copy ? "copy" : "save", id: r.id, draft }),
  );
  const alias = form.elements.envKey;
  alias.addEventListener("change", () => {
    const key = config.keys.find((k) => k.name === alias.value);
    if (key && !form.elements.baseUrl.value) form.elements.baseUrl.value = key.baseUrl;
  });
}
function editKey(key) {
  const title = key ? t("Update API key", "更新 API 密钥") : t("Add API key", "新增 API 密钥");
  const content = [
    input(
      "name",
      t("Key alias", "密钥名称"),
      key?.name,
      'required placeholder="MY_API_KEY" pattern="[A-Z][A-Z0-9_]*_(KEY|TOKEN)" ' + (key ? "readonly" : ""),
      true,
    ),
    input(
      "baseUrl",
      t("Bound HTTPS base URL", "绑定的 HTTPS 基础地址"),
      key?.baseUrl,
      'type="url" required placeholder="https://api.example.com/v1" ' + (key ? "readonly" : ""),
      true,
    ),
    input(
      "secret",
      t("New secret", "新密钥"),
      "",
      'type="password" required autocomplete="new-password" spellcheck="false"',
      true,
    ),
    `<p>${key ? t("Replacing this value affects all linked routes.", "更新后，所有关联方案会使用新密钥。") : t("Use uppercase letters and end the alias in _KEY or _TOKEN. Bind it to the same URL in Routes.", "名称使用大写字母，以 _KEY 或 _TOKEN 结尾。请在方案中使用相同的接口地址。")}</p>`,
  ].join("");
  showDialog(title, content, t("Save key", "保存密钥"), (values) => {
    if (!key && config.keys.some((k) => k.name.toUpperCase() === values.name.toUpperCase()))
      throw new Error(t("This alias exists. Use Replace.", "该名称已存在，请使用更新操作。"));
    return api("keys", { action: "set", ...values });
  });
}
async function saved() {
  config = await api("config");
  $("#query").value = "";
  pageContent();
  toast(t("Saved. Restart Broker to apply changes.", "已保存，重启 Broker 后生效。"));
}
form.onsubmit = async (event) => {
  event.preventDefault();
  if ($("#save").disabled) return;
  const values = Object.fromEntries(new FormData(form));
  $("#save").disabled = true;
  $("#problem").hidden = true;
  try {
    await operation(values);
    dialog.close();
    await saved();
  } catch (e) {
    if (dialog.open) {
      $("#problem").textContent = message(e);
      $("#problem").hidden = false;
    } else toast(message(e));
  } finally {
    $("#save").disabled = false;
  }
};
dialog.onclose = () => {
  $("#fields").replaceChildren();
  operation = undefined;
};
dialog.oncancel = (e) => {
  if ($("#save").disabled) e.preventDefault();
};
$("#close").onclick = $("#cancel").onclick = () => {
  if (!$("#save").disabled) dialog.close();
};
async function action(type, id) {
  if (type === "open") {
    if (opening) return;
    opening = id;
    pageContent();
    try {
      await api("open", { agentId: id });
      toast(t("Sent to Codex CLI", "已请求在 Codex 终端打开"));
    } finally {
      opening = "";
      pageContent();
    }
    return;
  }
  const keys = page === "keys";
  const row = config[page].find((r) => (keys ? r.name : r.id) === id);
  if (type === "remove") {
    const note = keys
      ? t(
          "Removes only the local credential. Your provider key stays valid.",
          "只删除本机记录。供应商平台上的密钥仍然有效。",
        )
      : t(
          "The session history stays on disk. The original route may be needed to reopen it.",
          "历史会话仍保留在本机。重新打开时可能需要原方案。",
        );
    return showDialog(
      t("Delete ", "删除 ") + id + "?",
      `<p>${note}</p>`,
      t("Delete", "确认删除"),
      () => api(page, keys ? { action: "remove", name: id } : { action: "remove", id }),
      true,
    );
  }
  if (type === "default") {
    await api("routes", { action: type, id });
    await saved();
    return;
  }
  if (keys) editKey(row);
  else editRoute(row, type === "copy");
}
document.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (button?.disabled) return;
  const data = button?.dataset || {};
  if (data.page) switchPage(data.page);
  if (data.route !== undefined) switchPage("sessions", data.route);
  if (data.filter !== undefined) {
    status = data.filter;
    pageContent();
  }
  const row = event.target.closest("article[data-id]");
  if (data.action) action(data.action, row?.dataset.id).catch((e) => toast(message(e)));
  else if (
    !button &&
    row &&
    page === "sessions" &&
    !getSelection().toString() &&
    !row.querySelector("button").disabled
  )
    action("open", row.dataset.id).catch((e) => toast(message(e)));
});
$("#query").oninput = pageContent;
document.addEventListener("keydown", (event) => {
  if (
    event.key === "/" &&
    !dialog.open &&
    !event.ctrlKey &&
    !event.metaKey &&
    document.activeElement !== $("#query")
  ) {
    event.preventDefault();
    $("#query").focus();
  }
});
$("#theme").onclick = () => {
  dark = !dark;
  localStorage.setItem("theme", dark ? "dark" : "light");
  frame();
};
$("#lang").onclick = () => {
  language = language === "zh" ? "en" : "zh";
  localStorage.setItem("language", language);
  frame();
};
$("#refresh").onclick = () => refresh(true);
async function refresh(full = false) {
  if (loading) return;
  loading = true;
  $("#refresh").disabled = true;
  try {
    if (full || !updated) {
      config = await api("config");
      language ||= config.language;
      frame();
    }
    ({ sessions, warnings } = await api("sessions"));
    online = true;
    updated = Date.now();
    $("#notice").hidden = !warnings.length;
    $("#notice").textContent = warnings.length
      ? t("Some sessions could not be read. Try refreshing.", "部分会话暂时无法读取，请稍后刷新。")
      : "";
  } catch (e) {
    online = false;
    $("#notice").hidden = false;
    $("#notice").textContent = message(e);
  } finally {
    loading = false;
    $("#refresh").disabled = false;
    pageContent();
  }
}
frame();
refresh(true);
setInterval(() => {
  if (!document.hidden && !dialog.open) refresh();
}, 3000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh(true);
});
