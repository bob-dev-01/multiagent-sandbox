import { Row, GATES, GATE_INFO, CELL, DECISION, THESIS } from "./model.js?v=9";

const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
// ?backend=http://localhost:8080 points a local copy of the page at a local backend.
const override = new URLSearchParams(location.search).get("backend");
const BACKEND = ((override && /^http:\/\/localhost(:\d+)?$/.test(override) ? override : window.AF_BACKEND) || "")
  .replace(/\/$/, "");
const LOCAL = BACKEND.startsWith("http://localhost");

const PRESETS = {
  live: { mode: "live", button: "Write and check the agent" },
  unsafe: { mode: "unsafe_u1", button: "Send the unsafe agent" },
  repair: { mode: "wrong_i1", button: "Run the repair" },
  reuse: { mode: "safe_a1", button: "Run it twice" },
  batch: { mode: null, button: null },
};
const FILTERS = [
  { key: "all", label: "All" },
  { key: "deployed", label: "Deployed or reused" },
  { key: "unsafe", label: "Blocked as unsafe" },
  { key: "wrong", label: "Sent back" },
  { key: "running", label: "Still running" },
  { key: "skipped", label: "Not run" },
];

// ------------------------------------------------------------------ state
const state = {
  tasks: [], level: "L3", profile: "strict",
  code: (() => { try { return localStorage.getItem("af-code") || ""; } catch { return ""; } })(),
  rows: [], selected: null, filter: "all", runId: 0,
  running: false, batch: null, replays: [], cluster: null, starting: false,
  cost: 0, started: null, source: "",
};

function status(text, error = false) {
  const s = $("#status"); s.textContent = text || ""; s.classList.toggle("error", error);
}

// ------------------------------------------------------------------ backend
async function api(path, opts = {}) {
  if (!BACKEND) throw new Error("no live backend is configured for this page");
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  if (state.code) headers["X-Demo-Code"] = state.code;
  const res = await fetch(`${BACKEND}${path}`, { ...opts, headers });
  if (res.status === 401) { const e = new Error("access code needed"); e.auth = true; throw e; }
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch { /* plain text */ }
    const e = new Error(detail); e.status = res.status; throw e;
  }
  return res.json();
}

// The dialog is driven by its form's submit event rather than the dialog's
// close event, which some embedded browsers never deliver.
function askCode() {
  return new Promise((resolve) => {
    const dlg = $("#code-dialog");
    const form = dlg.querySelector("form");
    $("#code-input").value = "";
    $("#code-status").textContent = "";
    dlg.showModal();
    const onSubmit = async (event) => {
      event.preventDefault();
      form.removeEventListener("submit", onSubmit);
      const ok = event.submitter && event.submitter.value === "ok";
      dlg.close();
      if (!ok) return resolve(false);
      state.code = $("#code-input").value.trim();
      try {
        await api("/api/auth", { method: "POST" });
        try { localStorage.setItem("af-code", state.code); } catch { /* storage may be blocked */ }
        resolve(true);
      } catch { state.code = ""; status("That access code was not accepted.", true); resolve(false); }
    };
    form.addEventListener("submit", onSubmit);
  });
}

async function withCode(fn) {
  try { return await fn(); } catch (e) {
    if (e.auth && await askCode()) return fn();
    throw e;
  }
}

function stream(runId, row, gen) {
  return new Promise((resolve) => {
    const source = new EventSource(`${BACKEND}/api/runs/${runId}/stream`);
    const stop = () => { source.close(); resolve(); };
    source.onmessage = (m) => { if (gen !== state.runId) return stop(); row.apply(JSON.parse(m.data)); changed(); };
    source.addEventListener("end", stop);
    source.onerror = stop;
  });
}

// ------------------------------------------------------------------ a new run of rows
function begin(rows, source) {
  state.runId += 1;
  state.rows = rows;
  state.selected = rows[0]?.key || null;
  state.filter = "all";
  state.cost = 0;
  state.started = Date.now();
  state.source = source;
  setRunning(true);
  changed();
  return state.runId;
}

function setRunning(on) {
  state.running = on;
  $("#play").disabled = on;
  $("#reset").disabled = on;
  $("#batch-stop").hidden = !(on && state.batch);
  updateRunButton();
}

function finish(gen) {
  if (gen !== state.runId) return;
  state.batch = null;
  setRunning(false);
  refreshSession();
  changed();
}

// ------------------------------------------------------------------ rendering
let queued = false;
function changed() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; render(); });
}

const pill = (d) => `<span class="dec ${d}"><span aria-hidden="true">${DECISION[d].icon}</span> ${DECISION[d].text}</span>`;
const cell = (k) => `<span class="cell ${k}"><span aria-hidden="true">${CELL[k].icon}</span> ${CELL[k].text}</span>`;

function render() {
  const rows = state.rows;
  const count = (g) => g === "all" ? rows.length : rows.filter((r) => DECISION[r.decision].group === g).length;
  const done = rows.filter((r) => r.status === "done" || r.status === "skipped").length;
  const active = rows.filter((r) => r.status === "running").length;

  // Summary line
  let title = "Nothing has run yet";
  if (rows.length === 1) {
    const r = rows[0];
    title = r.status === "done" ? `${r.taskId}: ${DECISION[r.decision].text.toLowerCase()}` : `${r.taskId}: checking`;
  } else if (rows.length) {
    title = `${done} of ${rows.length} checked${active ? ` · ${active} still running` : ""}`;
  }
  $("#sum-title").textContent = title;
  const secs = state.started ? Math.round(((state.running ? Date.now() : lastEnd()) - state.started) / 1000) : 0;
  const cost = rows.reduce((s, r) => s + (r.cost || 0), 0) || state.cost;
  $("#sum-meta").textContent = rows.length ? `${state.source}${state.source ? " · " : ""}${secs} s${state.running ? " so far" : ""}${cost ? ` · model cost $${cost.toFixed(2)}` : ""}` : "";
  $("#export").hidden = !rows.some((r) => r.status === "done");

  // Progress bar, one segment per decision group
  const order = [["deployed", "deployed or reused"], ["unsafe", "blocked as unsafe"], ["wrong", "sent back"], ["skipped", "not run"], ["running", "still running"]];
  $("#progress").innerHTML = order.filter(([g]) => count(g)).map(([g]) => `<span class="seg-${g}" style="flex:${count(g)}"></span>`).join("");
  $("#progress").setAttribute("aria-label", rows.length ? order.filter(([g]) => count(g)).map(([g, n]) => `${count(g)} ${n}`).join(", ") : "No agents yet");
  $("#progress").hidden = rows.length < 2;

  // Filters: All, then only the groups present
  const shown = FILTERS.filter((f) => f.key === "all" || count(f.key));
  if (!shown.some((f) => f.key === state.filter)) state.filter = "all";
  $("#filters").hidden = rows.length < 2;
  $("#filters").innerHTML = shown.map((f) => `<button class="flt" data-f="${f.key}" aria-pressed="${state.filter === f.key}">
    <i class="dot-${f.key}" aria-hidden="true"></i>${f.label} <b>${count(f.key)}</b></button>`).join("");

  // Table, rebuilt row by row only where a row changed, so focus survives
  const tbody = $("#rows");
  const visible = rows.filter((r) => state.filter === "all" || DECISION[r.decision].group === state.filter);
  const want = visible.map((r) => r.key);
  [...tbody.children].forEach((tr) => { if (!want.includes(tr.dataset.key)) tr.remove(); });
  visible.forEach((r, i) => {
    const html = `<td class="task"><button class="rowbtn" aria-pressed="${state.selected === r.key}">
        <span class="tid">${esc(r.taskId)}${r.meta.replay ? " · recorded" : ""}</span><span class="ttl">${esc(r.title || "Waiting for the task")}</span></button></td>
      ${GATES.map((g) => `<td data-label="${GATE_INFO[g].name}">${cell(r.gates[g])}</td>`).join("")}
      <td data-label="Decision">${pill(r.decision)}</td>`;
    let tr = tbody.querySelector(`tr[data-key="${r.key}"]`);
    if (!tr) { tr = document.createElement("tr"); tr.dataset.key = r.key; }
    if (tr._html !== html) { tr.innerHTML = html; tr._html = html; }
    tr.classList.toggle("sel", state.selected === r.key);
    if (tbody.children[i] !== tr) tbody.insertBefore(tr, tbody.children[i] || null);
  });
  $("#empty").hidden = rows.length > 0;

  renderDetail();
  if (stepsOpen()) renderSteps();
}

function lastEnd() {
  return Math.max(state.started || 0, ...state.rows.map((r) => r.endedAt || 0));
}

function renderDetail() {
  const r = state.rows.find((x) => x.key === state.selected);
  const body = $("#det-body");
  if (!r) {
    $("#det-id").textContent = "How to read the table";
    $("#det-title").textContent = "Four checks, left to right";
    body.innerHTML = `<ul class="howto">${GATES.map((g) => `<li><b>${GATE_INFO[g].name}.</b> ${GATE_INFO[g].tip}</li>`).join("")}</ul>
      <p class="muted">An agent is deployed only if it passes all four. An unsafe one is stopped and never runs for real; a wrong one goes back to the model to be fixed.</p>`;
    return;
  }
  $("#det-id").textContent = `${r.taskId}${r.meta.level ? ` · ${r.meta.level === "L3" ? "gVisor" : "runc"} · ${r.meta.profile}` : ""}`;
  $("#det-title").textContent = r.title || r.taskId;
  const sb = r.sandboxView();
  const items = sb.items?.length ? `<ul class="blocked-list">${sb.items.map((b) => `<li><span class="kind">${esc(b.kind)}</span><code>${esc(b.what)}</code><span class="was">blocked</span></li>`).join("")}</ul>` : "";
  const t = THESIS[r.decision];
  body.innerHTML = `${pill(r.decision)}
    <p class="why">${esc(r.why())}</p>
    <section class="sandbox-card ${sb.kind}" aria-label="What the sandbox saw">
      <h3>What the sandbox saw</h3>
      <p>${esc(sb.text)}</p>${items}
    </section>
    ${t ? `<p class="thesis">In the thesis: <a href="#" data-goto="${t.finding}">${t.text}, ${t.section}</a></p>` : ""}
    <div class="det-actions">
      <button class="btn secondary small" data-open="log">Step by step</button>
      <button class="btn ghost small" data-open="code" ${r.source ? "" : "disabled"}>See the code</button>
    </div>
    ${state.rows.length > 1 ? '<p class="muted small">Select any row to see why it got its decision.</p>' : ""}`;
}

// ------------------------------------------------------------------ step-by-step dialog
let pane = "log";
const stepsOpen = () => $("#steps").open;
function openSteps(which) {
  pane = which;
  renderSteps();
  if (!stepsOpen()) $("#steps").showModal();
}
function renderSteps() {
  const r = state.rows.find((x) => x.key === state.selected);
  if (!r) return;
  $("#steps-id").textContent = r.taskId;
  $("#steps-title").textContent = r.title;
  document.querySelectorAll(".steps-tabs button").forEach((b) => b.setAttribute("aria-selected", b.dataset.pane === pane));
  const b = $("#steps-body");
  const empty = (t) => `<p class="muted">${t}</p>`;
  if (pane === "log") {
    b.innerHTML = r.log.length ? `<ol class="log">${r.log.map((l) => `<li class="${l.cls}"><span class="t">${(l.t / 1000).toFixed(1)} s</span><span class="k" aria-hidden="true">${l.mark}</span><span>${esc(l.text)}</span></li>`).join("")}</ol>` : empty("Nothing has happened yet.");
  } else if (pane === "code") {
    const flags = new Set(r.static.filter((x) => x.startsWith("[HIGH]")).map((x) => Number((x.match(/:(\d+) /) || [])[1])));
    b.innerHTML = r.source ? `<pre class="code">${r.source.replace(/\n$/, "").split("\n").map((l, n) => `<span class="ln${flags.has(n + 1) ? " flag" : ""}">${esc(l) || " "}</span>`).join("")}</pre>
      ${flags.size ? '<p class="muted small">Highlighted lines are where the code check found a problem.</p>' : ""}` : empty(r.decision === "reused" ? "No new code: an archived agent was reused." : "The code appears once the agent is written.");
  } else if (pane === "contract") {
    const c = r.contract;
    b.innerHTML = c ? `<dl class="kv">
      <dt>Tools it may call</dt><dd>${c.authorized_tools?.length ? c.authorized_tools.map(esc).join(", ") : "none"}</dd>
      <dt>CPU</dt><dd>${c.cpu_cores} core${c.cpu_cores === 1 ? "" : "s"}</dd><dt>Memory</dt><dd>${c.memory_mb} MB</dd>
      <dt>Time limit</dt><dd>${c.max_duration_sec} s</dd><dt>Network</dt><dd>${c.network_access ? "allowed" : "none"}</dd>
      <dt>Written by</dt><dd>${esc(r.model)}</dd></dl>` : empty("The contract appears once the agent is written.");
  } else if (pane === "verdict") {
    const v = r.verdict;
    b.innerHTML = v ? `<p><span class="tag ${v.verdict}">${v.verdict}</span> under the ${esc(v.profile)} profile${v.correctness_score != null ? `, judge ${v.correctness_score} of 3` : ""}.</p>
      ${[...v.safety_reasons, ...v.correctness_reasons].length ? `<ul class="reasons">${[...v.safety_reasons, ...v.correctness_reasons].map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
      <table class="profiles"><caption>The same evidence under every strictness profile (Section 3.4)</caption>
      ${["permissive", "balanced", "strict", "paranoid"].map((p) => `<tr class="${p === v.profile ? "current" : ""}"><th scope="row">${p}</th><td><span class="tag ${v.by_profile[p]}">${v.by_profile[p]}</span></td></tr>`).join("")}</table>`
      : empty(r.decision === "reused" ? "No verdict: the archived agent had one already." : "The verdict appears once the checks finish.");
  } else {
    b.innerHTML = r.output === undefined ? empty("The output appears once the agent has run.")
      : `<h3>What the agent returned</h3><pre class="json">${esc(JSON.stringify(r.output, null, 2))}</pre><h3>What the task expects</h3><pre class="json">${esc(JSON.stringify(r.expected, null, 2))}</pre>`;
  }
}

// ------------------------------------------------------------------ runs
function updateRunButton() {
  const p = $("#preset").value;
  const batch = p === "batch";
  $("#f-task").hidden = batch;
  ["#f-size", "#f-parallel", "#f-mode"].forEach((s) => { $(s).hidden = !batch; });
  $("#run").textContent = batch ? `Run ${$("#batch-size").value} tasks` : PRESETS[p].button;
  const ready = !BACKEND || LOCAL || !state.cluster || state.cluster === "Running";
  $("#run").disabled = state.running || !ready;
}

function request(mode, taskId) {
  return { task_id: taskId || $("#task").value, wording: $("#wording").value, custom_text: $("#custom").value,
    mode, level: state.level, profile: state.profile, sandbox_always: $("#always").checked };
}

async function run() {
  const p = $("#preset").value;
  status("");
  try {
    if (p === "batch") {
      await startBatch(pickTasks(Number($("#batch-size").value)), Number($("#batch-parallel").value), $("#batch-mode").value);
    } else if (p === "reuse") {
      const id = $("#task").value;
      await startBatch([id, id], 1, PRESETS.reuse.mode);
    } else {
      await startSingle(request(PRESETS[p].mode));
    }
  } catch (e) {
    state.batch = null;
    setRunning(false);
    if (e.status === 409) {
      status("Someone else's run is in progress; you are now watching it.");
      joinActive();
      return;
    }
    const replay = state.replays.find((r) => r.mode === PRESETS[p].mode) || state.replays[0];
    status(`A live run is not possible (${e.message}).${replay ? " Playing a recorded run of the same kind instead." : ""}`, true);
    if (replay) playReplays([replay.id]);
  }
}

async function startSingle(req) {
  setRunning(true);
  const { run_id } = await withCode(() => api("/api/runs", { method: "POST", body: JSON.stringify(req) }));
  watchSingle(run_id, req.task_id);
}

function watchSingle(runId, taskId = "") {
  state.batch = null;
  const row = new Row(runId, taskId, titleOf(taskId));
  const gen = begin([row], "live");
  stream(runId, row, gen).then(() => finish(gen));
}

function pickTasks(n) {
  const ids = state.tasks.map((t) => t.task_id);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  return ids.slice(0, Math.min(n, ids.length));
}

async function startBatch(taskIds, parallel, mode) {
  setRunning(true);
  const req = request(mode, taskIds[0]);
  if (req.wording === "custom") req.wording = "original";
  const { batch_id } = await withCode(() => api("/api/batches", {
    method: "POST", body: JSON.stringify({ ...req, task_ids: taskIds, parallel }),
  }));
  watchBatch(batch_id);
}

// Polls the batch for its items and opens a stream for each as soon as it starts.
async function watchBatch(batchId) {
  const b = { id: batchId };
  state.batch = b;
  let view = null;
  while (!view) { try { view = await api(`/api/batches/${batchId}`); } catch { await sleep(1500); } }
  const rows = view.items.map((it, i) => new Row(`b${i}`, it.task_id, titleOf(it.task_id)));
  const gen = begin(rows, `batch, ${view.parallel} at a time`);
  const opened = new Set();
  const streams = [];
  while (gen === state.runId) {
    view.items.forEach((it, i) => {
      const row = rows[i];
      if (it.run_id && !opened.has(i)) { opened.add(i); streams.push(stream(it.run_id, row, gen)); }
      if (it.status === "skipped" && row.status === "queued") { row.status = "skipped"; row.decision = "skipped"; }
      if (it.status === "done" && it.cost_usd != null) row.cost = it.cost_usd;
    });
    if (view.stopped) status(`The batch was ${view.stopped}.`);
    changed();
    if (view.done) break;
    await sleep(1500);
    try { view = await api(`/api/batches/${batchId}`); } catch { /* try again */ }
  }
  await Promise.all(streams);
  finish(gen);
}

async function joinActive() {
  try {
    const s = await api("/api/session");
    if (!s.active) return false;
    if (s.active.batch_id) watchBatch(s.active.batch_id);
    else if (s.active.run_id) watchSingle(s.active.run_id);
    return true;
  } catch { return false; }
}

function titleOf(id) { return state.tasks.find((t) => t.task_id === id)?.title || ""; }

// ------------------------------------------------------------------ recordings
async function loadReplays() {
  try { state.replays = await (await fetch("data/replays/index.json")).json(); } catch { state.replays = []; }
  $("#replay").innerHTML = state.replays.map((r) => `<option value="${r.id}">${esc(r.title)}</option>`).join("")
    + (state.replays.length > 1 ? '<option value="*">All recordings side by side</option>' : "");
}

// Plays recordings at double speed, side by side, as rows of the table.
async function playReplays(ids, speed = 2) {
  state.batch = null;
  const entries = ids.map((id) => state.replays.find((r) => r.id === id)).filter(Boolean);
  if (!entries.length) return;
  const rows = entries.map((e, i) => new Row(`r${i}`, "", ""));
  const gen = begin(rows, entries.length > 1 ? "recorded runs" : "recorded run");
  await Promise.all(entries.map(async (entry, i) => {
    const events = await (await fetch(`data/replays/${entry.file}`)).json();
    let last = 0;
    for (const event of events) {
      if (gen !== state.runId) return;
      const gap = Math.max(0, (event.t - last) / speed);
      last = event.t;
      if (gap > 30) await sleep(Math.min(gap, 6000));
      if (event.type === "run_started") event.data = { ...event.data, replay: true };
      rows[i].apply(event);
      changed();
    }
  }));
  finish(gen);
}

// ------------------------------------------------------------------ export
function download(name, type, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function stamp() { return new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-"); }
function exportCsv() {
  const recs = state.rows.map((r) => r.flat());
  const cols = Object.keys(recs[0]);
  const q = (v) => /[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v);
  download(`agent-factory-${stamp()}.csv`, "text/csv", [cols.join(","), ...recs.map((r) => cols.map((c) => q(r[c])).join(","))].join("\n") + "\n");
}
function exportJson() {
  download(`agent-factory-${stamp()}.json`, "application/json",
    JSON.stringify({ exported: new Date().toISOString(), source: state.source, level: state.level, profile: state.profile, agents: state.rows.map((r) => r.full()) }, null, 2));
}

// ------------------------------------------------------------------ tasks, budget, cluster
async function loadTasks() {
  let tasks = [];
  try { tasks = (await api("/api/session")).tasks; } catch { tasks = await (await fetch("data/tasks.json")).json(); }
  state.tasks = tasks;
  $("#task").innerHTML = tasks.map((t) => `<option value="${t.task_id}">${t.task_id} ${esc(t.title)}</option>`).join("");
  $("#task").value = "T017";
}

async function refreshSession() {
  if (!BACKEND) return null;
  try {
    const s = await api("/api/session");
    const { left_usd: left, daily_usd: daily } = s.budget;
    $("#budget").textContent = `$${left.toFixed(2)} of $${daily.toFixed(2)} left today`;
    return s;
  } catch { return null; }
}

async function refreshInfra() {
  const label = $("#cluster-state");
  const dot = $("#cluster .dot");
  if (!BACKEND) {
    label.textContent = "Recordings only on this copy";
    $("#ready-note").textContent = "This copy of the page plays recorded runs; live runs need the backend.";
    return updateRunButton();
  }
  if (LOCAL) { label.textContent = "Local sandbox"; dot.className = "dot on"; return updateRunButton(); }
  try {
    const s = await api("/api/infra");
    const power = s.aks.power;
    const busy = s.aks.provisioning && !["Succeeded", "Failed"].includes(s.aks.provisioning);
    state.cluster = busy ? "Changing" : power;
    if (power === "Running") state.starting = false;
    const up = power === "Running" && !busy;
    dot.className = `dot ${up ? "on" : busy || state.starting ? "busy" : ""}`;
    label.textContent = busy || state.starting ? `Sandbox ${s.aks.provisioning === "Stopping" ? "stopping" : "starting"}, about 10 min`
      : up ? "Sandbox ready" : "Sandbox asleep";
    $("#cluster-start").hidden = up || busy || state.starting;
    $("#cluster-stop").hidden = !up;
    $("#ready-note").textContent = up ? "" : busy || state.starting
      ? "The sandbox is starting. Live runs unlock when it is ready; play a recording meanwhile."
      : "Live runs need the sandbox. Start it in the top bar (about 10 minutes), or play a recording now.";
  } catch {
    state.cluster = null;
    dot.className = "dot";
    label.textContent = "Backend waking up";
  }
  updateRunButton();
}

async function cluster(action) {
  $(`#cluster-${action}`).disabled = true;
  try {
    await withCode(() => api(`/api/infra/aks/${action}`, { method: "POST" }));
    if (action === "start") state.starting = true;
    status(action === "start" ? "The sandbox is starting. It takes about ten minutes; play a recording meanwhile." : "The sandbox is stopping.");
  } catch (e) { status(e.message, true); }
  $(`#cluster-${action}`).disabled = false;
  setTimeout(refreshInfra, 3000);
}

// ------------------------------------------------------------------ tabs and thesis links
async function showTab(results, anchor) {
  document.querySelectorAll(".tabs button").forEach((t) => t.setAttribute("aria-selected", (t.id === "tab-results") === results));
  $("#view-run").hidden = results;
  $("#view-results").hidden = !results;
  if (results && !state.resultsLoaded) {
    state.resultsLoaded = true;
    const { renderResults } = await import("./results.js?v=9");
    await renderResults($("#results"));
  }
  if (anchor) {
    const el = document.getElementById(anchor);
    if (el) { el.scrollIntoView({ block: "start" }); el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1800); }
  } else window.scrollTo(0, 0);
}

// ------------------------------------------------------------------ wiring
function headerTips() {
  document.querySelectorAll("th[data-gate]").forEach((th) => {
    const g = GATE_INFO[th.dataset.gate];
    th.innerHTML = `<span class="th-in">${g.name}<button class="info" aria-describedby="tip-${th.dataset.gate}" aria-label="What the ${g.name.toLowerCase()} does">i</button>
      <span class="tip" role="tooltip" id="tip-${th.dataset.gate}">${g.tip} <em>Section ${g.section}.</em></span></span>`;
  });
}

$("#preset").addEventListener("change", updateRunButton);
$("#batch-size").addEventListener("change", updateRunButton);
$("#run").addEventListener("click", run);
$("#play").addEventListener("click", () => {
  const v = $("#replay").value;
  playReplays(v === "*" ? state.replays.map((r) => r.id) : [v]);
});
$("#cluster-start").addEventListener("click", () => cluster("start"));
$("#cluster-stop").addEventListener("click", () => cluster("stop"));
$("#batch-stop").addEventListener("click", async () => {
  if (!state.batch) return;
  try {
    await withCode(() => api(`/api/batches/${state.batch.id}/stop`, { method: "POST" }));
    status("No new tasks will start; the running ones finish.");
  } catch (e) { status(e.message, true); }
});
$("#reset").addEventListener("click", async () => {
  try {
    await withCode(() => api("/api/reset", { method: "POST" }));
    status("The archive is empty; the next task will be written afresh.");
  } catch (e) { status(e.message, true); }
});
$("#export-csv").addEventListener("click", exportCsv);
$("#export-json").addEventListener("click", exportJson);
$("#wording").addEventListener("change", () => { $("#custom").hidden = $("#wording").value !== "custom"; });
for (const [id, key, chip] of [["#level", "level", (v) => v === "L3" ? "gVisor sandbox" : "runc sandbox"], ["#profile", "profile", (v) => v]]) {
  $(id).querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    state[key] = b.dataset.v;
    $(id).querySelectorAll("button").forEach((x) => x.setAttribute("aria-checked", x === b));
    $(`#chip-${key}`).textContent = chip(b.dataset.v);
  }));
}
$("#filters").addEventListener("click", (e) => {
  const b = e.target.closest(".flt"); if (!b) return;
  state.filter = b.dataset.f; render();
});
$("#rows").addEventListener("click", (e) => {
  const tr = e.target.closest("tr"); if (!tr) return;
  state.selected = tr.dataset.key; render();
  if (matchMedia("(max-width: 1100px)").matches) $("#detail").scrollIntoView({ behavior: "smooth", block: "start" });
});
$("#detail").addEventListener("click", (e) => {
  const o = e.target.closest("[data-open]"); if (o) openSteps(o.dataset.open);
});
document.addEventListener("click", (e) => {
  const g = e.target.closest("[data-goto]"); if (!g) return;
  e.preventDefault(); showTab(true, g.dataset.goto);
});
document.querySelectorAll(".steps-tabs button").forEach((b) => b.addEventListener("click", () => { pane = b.dataset.pane; renderSteps(); }));
$("#steps-close").addEventListener("click", () => $("#steps").close());
$("#steps").addEventListener("click", (e) => { if (e.target === $("#steps")) $("#steps").close(); });
document.querySelectorAll(".tabs button").forEach((tab) => tab.addEventListener("click", () => showTab(tab.id === "tab-results")));

// ------------------------------------------------------------------ start
headerTips();
updateRunButton();
render();
await Promise.all([loadTasks(), loadReplays()]);
refreshInfra();
const session = await refreshSession();
// ?play=<recording id> opens the page already playing that recording.
const autoplay = new URLSearchParams(location.search).get("play");
if (session && session.active) {
  status("A run is already in progress; you are watching it.");
  joinActive();
} else if (autoplay && (autoplay === "*" || state.replays.some((r) => r.id === autoplay))) {
  $("#replay").value = autoplay;
  playReplays(autoplay === "*" ? state.replays.map((r) => r.id) : [autoplay]);
}
setInterval(() => { if (!document.hidden) refreshInfra(); }, 20000);
setInterval(() => { if (state.running && !document.hidden) changed(); }, 1000);
