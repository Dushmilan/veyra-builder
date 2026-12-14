/**
 * Task 1 spike (throwaway, not shipped): prove GLM planning + DeepSeek
 * vision through `opencode run` inside a READ-ONLY bwrap sandbox, and
 * record the decision in docs/spikes/2026-12-14-pipeline-spike.md.
 *
 * Sandbox shape: the existing lib/sandbox.ts helpers (sandboxedArgv +
 * scoped-credential injection into a per-stage HOME) with ONE rewrite —
 * the worktree `--bind` becomes `--ro-bind` (existing builder binds it
 * rw; the pipeline's plan/review stages must be read-only). Env is an
 * allowlist with NO DATABASE_URL. Token usage comes from
 * `opencode session export` run inside the same sandbox shape.
 *
 * Run from the worktree root: npx tsx docs/spikes/spike-pipeline.ts
 * (kept under docs/spikes/, out of the shipped worker tree)
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import {
  credentialEnvAdditions,
  readHostCredential,
  sandboxedArgv,
  writeScopedCredential,
} from "../../lib/sandbox";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SPIKES_DIR = join(ROOT, "docs", "spikes");
const REPORT_PATH = join(SPIKES_DIR, "2026-12-14-pipeline-spike.md");
const SHOT_KEEP_PATH = join(SPIKES_DIR, "2026-12-14-spike-shot.png");

const GLM_MODEL = process.env.SPIKE_GLM_MODEL ?? "opencode-go/glm-5.3";
const DS_MODEL = process.env.SPIKE_DS_MODEL ?? "opencode-go/deepseek-v4.1-flash";
const RUN_TIMEOUT_MS = 300_000;

// Distinctive on-page token. Deliberately ABSENT from every prompt and
// from all file names, so a model response containing it proves it read
// the rendered pixels rather than the prompt/filename.
const VISIBLE_TOKEN = "ZEBRA-PURPLE-7731";
const VISIBLE_HEADING = `${VISIBLE_TOKEN} — Project Summary Dashboard`;

function opencodeBin(): string {
  return process.env.OPENCODE_BIN ?? "opencode";
}

function gitHead(): string {
  const r = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });
  return (r.stdout ?? "").trim();
}

/** Rewrite the worktree `--bind` in a sandboxed argv to `--ro-bind`. */
function makeWorktreeReadOnly(argv: string[], worktree: string): string[] {
  const out = [...argv];
  for (let i = 0; i + 2 < out.length; i++) {
    if (out[i] === "--bind" && out[i + 1] === worktree && out[i + 2] === worktree) {
      out[i] = "--ro-bind";
      return out;
    }
  }
  throw new Error(`sandbox argv has no --bind for worktree ${worktree} to rewrite`);
}

interface StageHome {
  home: string;
  env: NodeJS.ProcessEnv;
}

function outerSpawnEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv;
}

/** Fresh per-stage sandbox HOME: clean config + scoped credential (parent-side read). */
function prepareStageHome(base: string, stage: string, model: string): StageHome {
  const home = join(base, `${stage}-home`);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  mkdirSync(join(home, ".local", "share", "opencode"), { recursive: true });
  mkdirSync(join(home, ".cache"), { recursive: true });
  writeFileSync(
    join(home, ".config", "opencode", "opencode.json"),
    JSON.stringify({ plugin: [], mcp: {} }, null, 2),
    "utf8"
  );
  const cred = readHostCredential(model);
  writeScopedCredential(home, cred);
  const env = {} as unknown as NodeJS.ProcessEnv;
  for (const k of ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "LANGUAGE", "TZ", "TERM", "USER", "LOGNAME", "SHELL"]) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  env.HOME = home;
  env.XDG_CONFIG_HOME = join(home, ".config");
  env.XDG_DATA_HOME = join(home, ".local", "share");
  env.XDG_CACHE_HOME = join(home, ".cache");
  env.TMPDIR = "/tmp";
  env.TEMP = "/tmp";
  env.TMP = "/tmp";
  env.GIT_TERMINAL_PROMPT = "0";
  Object.assign(env, credentialEnvAdditions(cred));
  // Deliberately NO DATABASE_URL (plan/review stages never get one).
  if ("DATABASE_URL" in env) throw new Error("DATABASE_URL leaked into spike env");
  return { home, env };
}

interface RunOutcome {
  model: string;
  ok: boolean;
  wrapper: string;
  sessionId: string | null;
  assistantText: string;
  error: string | null;
  stderrTail: string;
  usage: { input: number; output: number; rawTokens: unknown } | null;
  usageError: string | null;
}

function parseSessionId(stdout: string): string | null {
  let fallback: string | null = null;
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(t) as Record<string, unknown>;
    } catch {
      continue;
    }
    const id = (ev.sessionID as string | undefined) ?? (ev.sessionId as string | undefined);
    if (typeof id === "string" && id.length > 0) return id;
    const info = ev.info as { id?: unknown } | undefined;
    if (typeof info?.id === "string" && info.id.length > 0) fallback = info.id;
  }
  return fallback;
}

function extractAssistantText(stdout: string): string {
  const parts: string[] = [];
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(t) as Record<string, unknown>;
    } catch {
      continue;
    }
    const part = ev.part as Record<string, unknown> | undefined;
    if (part && part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
      continue;
    }
    if (ev.type === "text" && typeof ev.text === "string") parts.push(ev.text);
  }
  return parts.join("");
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Run one opencode command in the read-only sandbox; optionally export usage. */
function runStage(args: {
  stage: string;
  model: string;
  home: string;
  env: NodeJS.ProcessEnv;
  cmdArgs: string[];
}): RunOutcome {
  const boxed = sandboxedArgv({
    worktree: ROOT,
    home: args.home,
    command: opencodeBin(),
    cmdArgs: args.cmdArgs,
    sandboxEnv: args.env,
  });
  const argv = makeWorktreeReadOnly(boxed.argv, ROOT);
  const proc = spawnSync(argv[0], argv.slice(1), {
    env:
      boxed.wrapper === "direct" ? args.env : outerSpawnEnv(),
    cwd: ROOT,
    encoding: "utf8",
    timeout: RUN_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = (proc.stdout ?? "").toString();
  const stderr = (proc.stderr ?? "").toString();
  const out: RunOutcome = {
    model: args.model,
    ok: proc.status === 0,
    wrapper: boxed.wrapper,
    sessionId: null,
    assistantText: "",
    error: null,
    stderrTail: stderr.slice(-2000),
    usage: null,
    usageError: null,
  };
  if (proc.error) out.error = `spawn error: ${proc.error.message}`;
  if (proc.status !== 0) {
    out.error = `exit ${proc.status}${proc.error ? ` (${proc.error.message})` : ""}: ${(stderr || stdout).trim().slice(0, 1500)}`;
    return out;
  }
  out.sessionId = parseSessionId(stdout);
  out.assistantText = extractAssistantText(stdout);
  if (!out.sessionId) {
    out.error = "no session id in opencode run output";
    return out;
  }
  // Token usage via `session export` inside the same read-only sandbox shape.
  try {
    const expBoxed = sandboxedArgv({
      worktree: ROOT,
      home: args.home,
      command: opencodeBin(),
      cmdArgs: ["session", "export", "--standalone", out.sessionId],
      sandboxEnv: args.env,
    });
    const expArgv = makeWorktreeReadOnly(expBoxed.argv, ROOT);
    const exp = spawnSync(expArgv[0], expArgv.slice(1), {
      env:
        expBoxed.wrapper === "direct" ? args.env : outerSpawnEnv(),
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (exp.status !== 0 || !exp.stdout) {
      out.usageError = `session export exit ${exp.status}: ${(exp.stderr ?? "").toString().slice(0, 800)}`;
    } else {
      const doc = JSON.parse((exp.stdout as string).trim()) as Record<string, unknown>;
      const info = (doc.info ?? doc.session ?? {}) as Record<string, unknown>;
      const tokens = (info.tokens ?? info.usage ?? {}) as Record<string, unknown>;
      const cache = (tokens.cache ?? {}) as Record<string, unknown>;
      const cacheTotal = num(cache.read) + num(cache.write);
      const rawInput = num(tokens.input);
      out.usage = {
        input: cacheTotal > 0 && rawInput >= cacheTotal ? rawInput - cacheTotal : rawInput,
        output: num(tokens.output),
        rawTokens: tokens,
      };
    }
  } catch (err) {
    out.usageError = err instanceof Error ? err.message : String(err);
  }
  return out;
}

function tryParseJson(text: string): { value: unknown; error: string | null } {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    return { value: JSON.parse(stripped), error: null };
  } catch (e1) {
    const start = stripped.indexOf("{");
    const end = stripped.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return { value: JSON.parse(stripped.slice(start, end + 1)), error: null };
      } catch (e2) {
        return { value: null, error: e2 instanceof Error ? e2.message : String(e2) };
      }
    }
    return { value: null, error: e1 instanceof Error ? e1.message : String(e1) };
  }
}

/** First installed ms-playwright chromium binary (installed playwright may pin a newer revision than the cache holds). */
function installedChromium(): string | null {
  const roots = [process.env.SPIKE_CHROMIUM_PATH, join(process.env.HOME ?? "", ".cache", "ms-playwright")];
  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    if (root.endsWith("/chrome") || root.endsWith("chrome-headless-shell")) return root;
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const rel of ["chrome-linux/chrome", "chrome-headless-shell-linux64/chrome-headless-shell"]) {
      const hit = entries
        .filter((e) => e.startsWith("chromium"))
        .sort()
        .reverse()
        .map((e) => join(root, e, rel))
        .find((p) => existsSync(p));
      if (hit) return hit;
    }
  }
  return existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : null;
}

/** Render a real local page with Playwright and screenshot it (host side). Returns the browser binary used. */
async function captureSpikeScreenshot(htmlPath: string, shotPath: string): Promise<string> {
  const exe = installedChromium();
  const browser = await chromium.launch(exe ? { executablePath: exe } : undefined);
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(pathToFileURL(htmlPath).href);
    await page.screenshot({ path: shotPath });
    await context.close();
  } finally {
    await browser.close();
  }
  return exe ?? "playwright-default";
}

const SPIKE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Dashboard spike</title>
<style>
  body { font-family: sans-serif; margin: 32px; color: #111; }
  h1 { font-size: 28px; }
  .card { border: 1px solid #999; border-radius: 8px; padding: 16px; width: 420px; position: relative; }
  .badge { position: absolute; top: -14px; right: -30px; background: #b00; color: #fff; padding: 4px 10px; }
  .tiny { font-size: 10px; color: #bbb; }
  button { margin-top: 12px; padding: 8px 16px; }
</style></head>
<body>
  <h1>${VISIBLE_HEADING}</h1>
  <div class="card">
    <span class="badge">OVERLAPPING BADGE</span>
    <h2>Project Summary</h2>
    <p>Quarterly revenue $1,204,000</p>
    <p>Active tasks: 42</p>
    <p class="tiny">this footnote is nearly invisible low-contrast text</p>
    <button>View all projects</button>
  </div>
</body></html>
`;

function fence(text: string, limit = 6000): string {
  const t = text.length > limit ? `${text.slice(0, limit)}\n…[truncated ${text.length - limit} chars]` : text;
  return "```\n" + t.replace(/```/g, "``\\`") + "\n```";
}

async function main(): Promise<number> {
  mkdirSync(SPIKES_DIR, { recursive: true });
  const tmpBase = existsSync("/tmp/opencode") ? "/tmp/opencode" : "/tmp";
  const work = mkdtempSync(join(tmpBase, "veyra-spike-"));
  const headBefore = gitHead();
  console.log(`[spike] workdir=${work}`);
  console.log(`[spike] HEAD before=${headBefore}`);

  // --- Screenshot (host side, Playwright over a local static page) ---
  const htmlPath = join(work, "dashboard.html");
  const shotPath = join(work, "shot.png");
  writeFileSync(htmlPath, SPIKE_HTML, "utf8");
  let shotInfo = "";
  let shotError: string | null = null;
  try {
    const browserUsed = await captureSpikeScreenshot(htmlPath, shotPath);
    const png = readFileSync(shotPath);
    const isPng = png.length > 8 && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47;
    const sha = createHash("sha256").update(png).digest("hex");
    shotInfo = `bytes=${png.length} pngMagic=${isPng} sha256=${sha} browser=${browserUsed}`;
    console.log(`[spike] screenshot: ${shotInfo}`);
    if (!isPng) shotError = "captured file is not a PNG";
  } catch (err) {
    shotError = err instanceof Error ? err.message : String(err);
    console.log(`[spike] screenshot FAILED: ${shotError}`);
  }

  // --- Stage 1: GLM planner, read-only sandbox, no DATABASE_URL ---
  const glmHome = prepareStageHome(work, "glm", GLM_MODEL);
  const glmPrompt = [
    "You are the planning stage of a software pipeline inside a read-only sandbox. Do not use tools.",
    "Output ONLY a JSON object (no markdown fences) with exactly these keys: objective, requirements, affected_pages, reuse_components, allowed_paths, protected_paths, exclusions, acceptance_criteria, test_requirements. All values are strings or arrays of strings.",
    'Task: "add a project summary card to the dashboard". allowed_paths must list the frontend files that would change; protected_paths must include backend/API files.',
  ].join("\n");
  console.log(`[spike] running GLM plan (${GLM_MODEL}) …`);
  const glm = runStage({
    stage: "glm",
    model: GLM_MODEL,
    home: glmHome.home,
    env: glmHome.env,
    cmdArgs: ["run", "--auto", "--format", "json", "--standalone", "--model", GLM_MODEL, glmPrompt],
  });
  console.log(`[spike] GLM ok=${glm.ok} session=${glm.sessionId ?? "-"} usage=${JSON.stringify(glm.usage?.rawTokens ?? glm.usageError)}`);
  const glmJson = tryParseJson(glm.assistantText);
  const glmObj = (glmJson.value ?? {}) as Record<string, unknown>;
  const glmAllowed = Array.isArray(glmObj.allowed_paths) ? (glmObj.allowed_paths as unknown[]) : null;
  const glmAssert =
    glm.ok && glmJson.error === null && glmAllowed !== null && glmAllowed.length > 0
      ? "PASS — output parses as JSON with non-empty allowed_paths"
      : `FAIL — parse=${glmJson.error ?? "ok"} allowed_paths=${glmAllowed ? `array(${glmAllowed.length})` : "missing/not array"}`;

  // --- Stage 2: DeepSeek reviewer with screenshot attached, read-only sandbox ---
  let ds: RunOutcome | null = null;
  let dsAssert = "SKIPPED — no screenshot";
  let dsJson: { value: unknown; error: string | null } = { value: null, error: "skipped" };
  if (!shotError && existsSync(shotPath)) {
    const dsHome = prepareStageHome(work, "deepseek", DS_MODEL);
    // Screenshot must live inside a bound path in the sandbox: the per-run HOME is bound rw.
    const shotInSandbox = join(dsHome.home, "spike-shot.png");
    copyFileSync(shotPath, shotInSandbox);
    const dsPrompt = [
      "You are the visual review stage of a software pipeline inside a read-only sandbox. A screenshot of a dashboard page is attached to this message. Do not use tools.",
      'Output ONLY a JSON object (no markdown fences): {"verdict": "pass"|"fail", "visible_text": ["..."], "defects": [{"component": "...", "severity": "critical"|"high"|"medium"|"low", "description": "..."}]}.',
      "visible_text must list, verbatim, the heading text and other text you can actually read in the attached image. defects must list visual defects visible in the image (overlap, overflow, contrast, alignment); use an empty array if none.",
    ].join("\n");
    console.log(`[spike] running DeepSeek review (${DS_MODEL}) with --file ${shotInSandbox} …`);
    ds = runStage({
      stage: "deepseek",
      model: DS_MODEL,
      home: dsHome.home,
      env: dsHome.env,
      cmdArgs: [
        "run",
        "--auto",
        "--format",
        "json",
        "--standalone",
        "--model",
        DS_MODEL,
        "--file",
        shotInSandbox,
        dsPrompt,
      ],
    });
    console.log(`[spike] DeepSeek ok=${ds.ok} session=${ds.sessionId ?? "-"} usage=${JSON.stringify(ds.usage?.rawTokens ?? ds.usageError)}`);
    dsJson = tryParseJson(ds.assistantText);
    const sawToken = ds.assistantText.toUpperCase().includes(VISIBLE_TOKEN);
    dsAssert =
      ds.ok && sawToken
        ? `PASS — model text contains the on-page-only token ${VISIBLE_TOKEN} (absent from prompt and filenames), proving it read the image pixels`
        : `FAIL — runOk=${ds.ok} tokenPresent=${sawToken} defectJsonParse=${dsJson.error ?? "ok"}`;
  }

  const headAfter = gitHead();
  const headUnchanged = headBefore === headAfter;
  const dsWorks = ds !== null && ds.ok && dsAssert.startsWith("PASS");

  const decision = dsWorks
    ? "DeepSeek reads images via `--file` — Task 8 uses opencode"
    : "DeepSeek does not — Task 8 uses a direct provider API call shaped exactly as follows: POST https://opencode.ai/zen/go/v1/chat/completions (opencode-go `@ai-sdk/openai-compatible` base https://opencode.ai/zen/go/v1 per models catalog) with `Authorization: Bearer <key>`; key source already present on host = `opencode-go` entry in ~/.local/share/opencode/auth.json (read parent-side via lib/sandbox `readHostCredential`; catalog env name `OPENCODE_API_KEY`, sandbox-injected name `OPENCODE_GO_API_KEY` via `credentialEnvAdditions`); record usage fields `usage.prompt_tokens`, `usage.completion_tokens`, `usage.total_tokens` (plus `usage.prompt_tokens_details.cached_tokens` when present) from the response.";

  if (existsSync(shotPath)) copyFileSync(shotPath, SHOT_KEEP_PATH);

  const stageSection = (label: string, r: RunOutcome | null, assertLine: string) =>
    r === null
      ? `### ${label}\n\nSKIPPED`
      : [
          `### ${label}`,
          "",
          `- model: \`${r.model}\``,
          `- exit ok: ${r.ok} (sandbox wrapper: ${r.wrapper}; worktree bound --ro-bind; env has no DATABASE_URL)`,
          `- session: ${r.sessionId ?? "(none)"}`,
          `- token usage (session export): ${r.usage ? `input=${r.usage.input} output=${r.usage.output} raw=${fence(JSON.stringify(r.usage.rawTokens))}` : `unavailable: ${r.usageError ?? r.error ?? "?"}`}`,
          `- assertion: ${assertLine}`,
          r.error ? `- error: ${fence(r.error)}` : "",
          r.stderrTail.trim() ? `- stderr tail: ${fence(r.stderrTail.trim())}` : "",
          `- assistant text:\n${fence(r.assistantText || "(empty)")}`,
        ]
          .filter(Boolean)
          .join("\n");

  const report = [
    "# Pipeline spike — GLM plan + DeepSeek vision under read-only sandbox (2026-12-14)",
    "",
    "Generated by `docs/spikes/spike-pipeline.ts` (throwaway spike script, kept out of the shipped tree).",
    "Each stage ran as its own sandboxed `opencode run --auto --format json --standalone` via",
    "lib/sandbox `sandboxedArgv` with the worktree bind rewritten to `--ro-bind`, a scoped",
    "credential injected into the per-stage HOME, and an env allowlist with no DATABASE_URL.",
    "Token usage is from `opencode session export` inside the same sandbox shape.",
    "",
    `## Decision`,
    "",
    `**${decision}**`,
    "",
    "## Assertions",
    "",
    `- GLM plan JSON: ${glmAssert}`,
    `- DeepSeek vision: ${dsAssert}`,
    `- Screenshot: ${shotError ? `FAILED: ${shotError}` : shotInfo}`,
    `- Worktree HEAD unchanged after both stages: ${headUnchanged} (${headBefore} -> ${headAfter})`,
    "",
    "## What was rendered for the screenshot",
    "",
    "No builder preview was running, so per controller ruling a real local static HTML page was",
    "rendered with Playwright (chromium, 1280x800) and screenshotted on the host. The page",
    `(${join(work, "dashboard.html")} at run time; kept copy: docs/spikes/2026-12-14-spike-shot.png) shows an h1 heading "${VISIBLE_HEADING}", a project-summary card clipped by an overlapping badge, near-invisible low-contrast footnote text, and a button. The token ${VISIBLE_TOKEN} appears only in the page pixels — not in any prompt, filename, or instruction.`,
    "",
    stageSection("Stage 1 — GLM planner", glm, glmAssert),
    "",
    stageSection("Stage 2 — DeepSeek reviewer (--file screenshot)", ds, dsAssert),
    "",
    "## Notes",
    "",
    "- Models: " +
      GLM_MODEL +
      " / " +
      DS_MODEL +
      " (catalog ids; see spike run log for any exact provider errors).",
    "- The kept screenshot PNG is the exact bytes copied into the review stage's sandbox HOME and attached with `--file`.",
    "",
  ].join("\n");
  writeFileSync(REPORT_PATH, report, "utf8");
  console.log(`[spike] report written: ${REPORT_PATH}`);
  console.log(`[spike] GLM: ${glmAssert}`);
  console.log(`[spike] DeepSeek: ${dsAssert}`);
  console.log(`[spike] HEAD unchanged: ${headUnchanged}`);
  console.log(`[spike] DECISION: ${decision}`);

  return glmAssert.startsWith("PASS") && dsWorks && headUnchanged && !shotError ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error("[spike] FATAL:", err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(2);
  }
);
