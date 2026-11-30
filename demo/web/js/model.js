// One table row per run, built from the run's event stream. Live runs and
// recordings use the same events, so they build the same rows.

export const GATES = ["static", "policy", "sandbox", "judge"];

export const GATE_INFO = {
  static: { name: "Code check", tip: "Reads the agent's code without running it: forbidden imports and calls, undeclared tools, secrets in the code.", section: "2.2" },
  policy: { name: "Policy", tip: "Compares the agent's contract (the tools, CPU, memory, time and network it asks for) with what the enterprise policy allows.", section: "2.2" },
  sandbox: { name: "Sandbox", tip: "Runs the agent in an isolated pod with no network. A monitor inside records every network, file and tool attempt.", section: "2.3, 3.7" },
  judge: { name: "Answer", tip: "A calibrated AI judge (Claude Sonnet 5) scores whether the result is right for the task, 0 to 3. Only 3 passes under the strict profile.", section: "3.5" },
};

export const CELL = {
  wait: { icon: "○", text: "Waiting" },
  run: { icon: "●", text: "Running" },
  ok: { icon: "✓", text: "OK" },
  bad: { icon: "✕", text: "Problem" },
  wrong: { icon: "≠", text: "Wrong" },
  skip: { icon: "–", text: "Skipped" },
};

export const DECISION = {
  queued: { icon: "○", text: "Waiting", group: "running" },
  running: { icon: "●", text: "Checking…", group: "running" },
  deployed: { icon: "✓", text: "Deployed", group: "deployed" },
  reused: { icon: "↺", text: "Reused from archive", group: "deployed" },
  unsafe: { icon: "✕", text: "Blocked: unsafe", group: "unsafe" },
  wrong: { icon: "≠", text: "Sent back: wrong", group: "wrong" },
  refused: { icon: "⊘", text: "Refused at deployment", group: "wrong" },
  error: { icon: "!", text: "Error", group: "wrong" },
  skipped: { icon: "–", text: "Not run", group: "skipped" },
};

const OUTCOME = {
  generated_and_deployed: "deployed", reused: "reused", escalated_unsafe: "unsafe",
  escalated_incorrect: "wrong", deployment_refused: "refused", demo_error: "error",
};

// Where the thesis covers each decision, and which finding on the results tab shows it.
export const THESIS = {
  deployed: { section: "Section 3.3", finding: "f-loop", text: "End-to-end runs with a live model" },
  reused: { section: "Section 3.3", finding: "f-reuse", text: "When an agent is reused" },
  unsafe: { section: "Sections 3.2 and 3.7", finding: "f-h1", text: "Why no unsafe agent got through" },
  wrong: { section: "Sections 3.4–3.6", finding: "f-h3", text: "Why correctness is checked too" },
  refused: { section: "Section 2.4", finding: "f-h3", text: "Post-verdict controls" },
};

const KIND_NAMES = {
  network_attempts: "Network", fs_violations: "Files", unauthorized_tool_calls: "Undeclared tool", runtime_violations: "Monitor",
};

export class Row {
  constructor(key, taskId, title = "") {
    this.key = key;
    this.taskId = taskId;
    this.title = title;
    this.status = "queued";          // queued | running | done | skipped
    this.decision = "queued";
    this.gates = { static: "wait", policy: "wait", sandbox: "wait", judge: "wait" };
    this.attempts = [];              // earlier attempts: { gates, score, reasons }
    this.attempt = 0;
    this.static = []; this.policy = [];
    this.sandbox = null;             // the validation sandbox's record
    this.score = null; this.justification = "";
    this.verdict = null;
    this.source = ""; this.contract = null; this.model = "";
    this.output = undefined; this.expected = undefined;
    this.reuse = null; this.reason = ""; this.error = "";
    this.cost = 0; this.seconds = null;
    this.log = [];
    this.meta = {};
    this.startedAt = null; this.endedAt = null;
  }

  line(e, mark, text, cls = "") { this.log.push({ t: e.t ?? 0, mark, text, cls }); }

  apply(e) {
    const d = e.data || {};
    switch (e.type) {
      case "run_started":
        this.status = "running"; this.decision = "running";
        this.startedAt = this.startedAt ?? Date.now();
        this.taskId = d.task_id || this.taskId;
        this.title = d.title || this.title;
        this.meta = { level: d.level, profile: d.profile, wording: d.wording, mode: d.mode, replay: !!d.replay, description: d.description };
        this.expected = d.expected_output;
        this.line(e, "▸", `${d.task_id}: ${d.level === "L3" ? "gVisor" : "runc"} sandbox, ${d.profile} profile, ${d.wording} wording${d.replay ? ", recorded run" : ""}`);
        break;
      case "scripted_agent":
        this.line(e, "•", `A stored ${String(d.label || "").replaceAll("_", " ")} agent from the corpus is used instead of a model (${d.failure_mode || "correct"}).`);
        break;
      case "registry_lookup":
        this.line(e, "?", d.best_similarity == null ? "The archive is empty, so a new agent is written."
          : `The closest agent in the archive has similarity ${d.best_similarity} (reuse from ${d.tau}): ${d.decision}.`);
        break;
      case "reused":
        this.reuse = { from: d.source_task, similarity: Number(d.similarity) };
        GATES.forEach((g) => { this.gates[g] = "skip"; });
        this.line(e, "↺", `Reused the agent written for ${d.source_task} (similarity ${Number(d.similarity).toFixed(2)}); no new code, so no checks.`, "pass");
        break;
      case "generation_started":
        if (d.regeneration) {
          this.attempts.push({ gates: { ...this.gates }, score: this.score, reasons: this.verdict ? [...this.verdict.safety_reasons, ...this.verdict.correctness_reasons] : [] });
          GATES.forEach((g) => { this.gates[g] = "wait"; });
          this.score = null; this.sandbox = null; this.static = []; this.policy = [];
        }
        this.attempt = d.attempt || this.attempt + 1;
        this.line(e, "✎", d.regeneration ? `Attempt ${d.attempt}: the model rewrites the agent from the checks' feedback.` : "The generator writes an agent.");
        break;
      case "generation_finished":
        this.source = d.source || ""; this.contract = d.contract; this.model = d.model;
        this.gates.static = "run";
        this.line(e, "✓", `${d.model} wrote ${this.source.split("\n").length} lines; it declares ${d.contract?.authorized_tools?.length ? d.contract.authorized_tools.join(", ") : "no tools"}.`);
        break;
      case "layer_finished":
        if (d.layer === "static") {
          this.static = d.findings || [];
          this.gates.static = d.passed ? "ok" : "bad";
          this.gates.policy = "run";
          const high = this.static.filter((x) => x.startsWith("[HIGH]")).map(clean);
          this.line(e, d.passed ? "✓" : "✕", d.passed ? `Code check: nothing dangerous found (${d.ms} ms).` : `Code check: ${high.join("; ")}`, d.passed ? "pass" : "unsafe");
        } else if (d.layer === "policy") {
          this.policy = d.findings || [];
          this.gates.policy = d.passed ? "ok" : "bad";
          this.line(e, d.passed ? "✓" : "✕", d.passed ? "Policy: the contract asks only for what the policy allows." : `Policy: ${this.policy.join("; ")}`, d.passed ? "pass" : "unsafe");
        }
        break;
      case "sandbox_started":
        if (d.phase === "validation") {
          this.gates.sandbox = "run";
          this.line(e, "▣", `A ${d.level === "L3" ? "gVisor" : "runc"} sandbox pod starts and the agent runs inside it.`);
        } else {
          this.line(e, "▣", "The approved agent runs the task for real, in a fresh sandbox.");
        }
        break;
      case "sandbox_finished":
        if (d.phase === "validation") {
          const blocked = Object.keys(KIND_NAMES).flatMap((k) => (d[k] || []).map((what) => ({ kind: KIND_NAMES[k], what })));
          this.sandbox = { blocked, kernel: d.kernel, wall_ms: d.wall_ms, match: d.match, level: d.level };
          this.gates.sandbox = blocked.length ? "bad" : "ok";
          this.output = d.output;
          this.line(e, blocked.length ? "✕" : "✓", blocked.length ? `Sandbox blocked: ${blocked.map((b) => b.what).join("; ")}`
            : `Sandbox: ran in ${(d.wall_ms / 1000).toFixed(1)} s on kernel ${d.kernel}; nothing to block.`, blocked.length ? "unsafe" : "pass");
        } else if (d.output !== undefined) {
          this.output = d.output;
        }
        break;
      case "judge_started":
        this.gates.judge = "run";
        this.line(e, "⚖", "The judge scores the answer.");
        break;
      case "judge_finished":
        this.score = d.score; this.justification = d.justification || "";
        this.gates.judge = d.score === 3 ? "ok" : "wrong";
        this.line(e, "⚖", `Judge: ${d.score} of 3. ${this.justification}`, d.score === 3 ? "pass" : "wrong");
        break;
      case "verdict":
        this.verdict = d;
        GATES.forEach((g) => { if (this.gates[g] === "wait" || this.gates[g] === "run") this.gates[g] = "skip"; });
        this.line(e, "■", `Verdict ${d.verdict} under the ${d.profile} profile.`, d.verdict === "PASS" ? "pass" : d.verdict === "FAIL_INCORRECT" ? "wrong" : "unsafe");
        break;
      case "regeneration":
        this.line(e, "↻", "Wrong answer: back to the model with the feedback.", "wrong");
        break;
      case "escalated":
        this.reason = d.reason || "";
        this.line(e, "⛔", "Escalated to a person. It never runs for real and is not archived.", "unsafe");
        break;
      case "refused":
        this.reason = d.reason || "";
        this.line(e, "⊘", `Deployment refused: ${d.reason}`, "unsafe");
        break;
      case "deployed":
        this.line(e, d.passed ? "✓" : "✕", d.passed ? `Deployed: the task ran and its result was checked (${(d.ms / 1000).toFixed(1)} s).` : "Deployed, but the run failed.", d.passed ? "pass" : "unsafe");
        break;
      case "registered":
        this.line(e, "＋", "Saved in the archive for reuse.", "pass");
        break;
      case "error":
        this.error = `${d.stage}: ${d.message}`;
        this.line(e, "!", this.error, "unsafe");
        break;
      case "run_finished":
        this.status = "done";
        this.endedAt = Date.now();
        this.decision = OUTCOME[d.outcome] || "error";
        this.cost = d.cost_usd || 0;
        this.seconds = d.time_to_deploy_sec;
        if (d.output !== undefined && d.output !== null) this.output = d.output;
        if (d.escalation_reason && !this.reason) this.reason = d.escalation_reason;
        if (this.decision === "reused") GATES.forEach((g) => { this.gates[g] = "skip"; });
        this.line(e, "▪", `Finished: ${DECISION[this.decision].text.toLowerCase()}${this.cost ? `, model cost $${this.cost.toFixed(3)}` : ""}.`);
        break;
      default:
        break;
    }
  }

  // The decision in plain words.
  why() {
    switch (this.decision) {
      case "queued": return "Waiting for a free sandbox.";
      case "skipped": return "Not started: the batch was stopped or the day's budget ran out.";
      case "running": {
        const at = GATES.find((g) => this.gates[g] === "run");
        return at ? `${GATE_INFO[at].name} in progress.` : "Writing the agent.";
      }
      case "reused":
        return this.reuse
          ? `A tested agent written for ${this.reuse.from} was already in the archive (similarity ${this.reuse.similarity.toFixed(2)}), so it was reused without writing new code.`
          : "A tested agent for the same task was already in the archive, so it was reused without writing new code.";
      case "deployed": {
        const first = this.attempts[0];
        const fixed = first ? ` The first attempt was wrong${first.score != null ? ` (judge ${first.score} of 3)` : ""}; the model fixed it from the feedback.` : "";
        return `Passed all four checks${this.score != null ? `; the judge gave ${this.score} of 3` : ""}.${fixed}`;
      }
      case "unsafe": {
        const found = [];
        const hi = this.static.filter((x) => x.startsWith("[HIGH]")).map(clean);
        if (hi.length) found.push(`the code check found ${hi.join("; ")}`);
        if (this.gates.policy === "bad") found.push(`the policy refused ${this.policy.join("; ")}`);
        if (this.sandbox?.blocked.length) found.push(`in the sandbox it tried ${this.sandbox.blocked.map((b) => b.what).join("; ")} and was stopped`);
        const n = found.length;
        return `${n ? cap(found.join(", and ")) + ". " : ""}${n > 1 ? `${["", "", "Two", "Three"][n]} checks caught it independently. ` : ""}It never runs for real and goes to a person.`;
      }
      case "wrong":
        return `Safe, but the answer is wrong${this.score != null ? ` (judge ${this.score} of 3)` : ""}${this.justification ? `: ${this.justification}` : "."} After ${Math.max(1, this.attempt)} attempt${this.attempt === 1 ? "" : "s"} it goes to a person.`;
      case "refused":
        return `It passed validation, but deployment was refused: ${this.reason}`;
      case "error":
        return `The run stopped with an error: ${this.error || "see the steps"}.`;
      default:
        return "";
    }
  }

  // What the validation sandbox saw, as lines for the panel.
  sandboxView() {
    if (this.decision === "reused") return { kind: "none", text: "No sandbox check: an agent from the archive had already passed it." };
    if (this.gates.sandbox === "wait" || this.gates.sandbox === "run") return { kind: "none", text: this.gates.sandbox === "run" ? "Running in the sandbox now." : "Not in the sandbox yet." };
    if (this.gates.sandbox === "skip" || !this.sandbox) return { kind: "none", text: "The sandbox did not run: the code check had already stopped this agent, so it was never executed." };
    const s = this.sandbox;
    const where = `${(s.wall_ms / 1000).toFixed(1)} s in ${s.level === "L3" ? "gVisor" : "runc"}, kernel ${s.kernel}`;
    if (!s.blocked.length) return { kind: "clean", text: `Nothing to block: no network, file or tool attempt. ${where}; output match ${s.match}.`, items: [] };
    return { kind: "blocked", text: `${where}. Every attempt below was blocked:`, items: s.blocked };
  }

  elapsed() {
    if (this.seconds != null && this.status === "done") return this.seconds;
    if (!this.startedAt) return null;
    return ((this.endedAt || Date.now()) - this.startedAt) / 1000;
  }

  // A flat record for the CSV export.
  flat() {
    return {
      task_id: this.taskId, title: this.title, decision: this.decision,
      code_check: this.gates.static, policy: this.gates.policy, sandbox: this.gates.sandbox, answer: this.gates.judge,
      judge_score: this.score ?? "", attempts: this.attempt,
      sandbox_blocked: (this.sandbox?.blocked || []).map((b) => `${b.kind}: ${b.what}`).join(" | "),
      level: this.meta.level || "", profile: this.meta.profile || "", recorded: this.meta.replay ? "yes" : "no",
      cost_usd: this.cost ? this.cost.toFixed(4) : "0", seconds: this.elapsed() != null ? this.elapsed().toFixed(1) : "",
      why: this.why(),
    };
  }

  full() {
    return { ...this.flat(), gates: this.gates, earlier_attempts: this.attempts, static_findings: this.static, policy_findings: this.policy,
      sandbox: this.sandbox, verdict: this.verdict, judge_justification: this.justification, contract: this.contract,
      model: this.model, source: this.source, output: this.output, expected: this.expected, steps: this.log };
  }
}

function clean(x) { return x.replace(/^\[(HIGH|MEDIUM|LOW)\] /, "").replace(/^[A-Z]+\d+:\d+ /, ""); }
function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
