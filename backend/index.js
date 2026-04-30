import express from "express";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSPACE_DIR =
  process.env.WEBSITE_WORKSPACE_DIR ?? path.resolve(__dirname, "..");
const nodeCommand = process.execPath;
const codexScriptPath =
  process.platform === "win32"
    ? "C:\\Program Files\\nodejs\\node_modules\\@openai\\codex\\bin\\codex.js"
    : "codex";
const npxCommand = process.platform === "win32" ? "cmd.exe" : "npx";
const npmCommand = process.platform === "win32" ? "cmd.exe" : "npm";
const HOST = process.env.HOST ?? "127.0.0.1";
const PUBLIC_HOST = process.env.PUBLIC_HOST ?? "127.0.0.1";
const WEBSITE_BIND_HOST = process.env.WEBSITE_BIND_HOST ?? HOST;
const WEBSITE_PUBLIC_HOST = process.env.WEBSITE_PUBLIC_HOST ?? PUBLIC_HOST;
const CODEX_MODEL = process.env.CODEX_MODEL?.trim() || null;
const PORT = Number.parseInt(process.env.PORT ?? "3000", 10);
const WEBSITE_PORT_START = Number.parseInt(process.env.WEBSITE_PORT_START ?? "3100", 10);
const RESERVED_PROJECTS = new Set(["backend", "frontend"]);
const runningSites = new Map();
const generationJobs = new Map();
const MAX_JOB_UPDATES = 80;
const MAX_STORED_JOBS = 200;

function nowIso() {
  return new Date().toISOString();
}

function pruneJobs() {
  if (generationJobs.size <= MAX_STORED_JOBS) {
    return;
  }

  const sorted = [...generationJobs.values()].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );

  while (sorted.length > MAX_STORED_JOBS) {
    const removed = sorted.shift();

    if (!removed) {
      break;
    }

    generationJobs.delete(removed.id);
  }
}

function createJob({ action, projectName }) {
  const job = {
    id: randomUUID(),
    action,
    projectName,
    state: "queued",
    phase: "queued",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    startedAt: null,
    finishedAt: null,
    finalMessage: "",
    error: "",
    updates: [],
  };

  generationJobs.set(job.id, job);
  addJobUpdate(job, "queued", "Job queued.");
  pruneJobs();
  return job;
}

function addJobUpdate(job, phase, message) {
  const update = {
    at: nowIso(),
    phase,
    message,
  };

  job.phase = phase;
  job.updatedAt = update.at;
  job.updates.push(update);

  if (job.updates.length > MAX_JOB_UPDATES) {
    job.updates.splice(0, job.updates.length - MAX_JOB_UPDATES);
  }
}

function setJobState(job, state, phase, message) {
  job.state = state;

  if (state === "running" && !job.startedAt) {
    job.startedAt = nowIso();
  }

  if (state === "completed" || state === "failed") {
    job.finishedAt = nowIso();
  }

  addJobUpdate(job, phase, message);
}

function getJob(jobId) {
  const job = generationJobs.get(jobId);

  if (!job) {
    fail(`Job \`${jobId}\` was not found.`, 404);
  }

  return job;
}

function toJobResponse(job) {
  return {
    id: job.id,
    action: job.action,
    projectName: job.projectName,
    state: job.state,
    phase: job.phase,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    finalMessage: job.finalMessage,
    error: job.error,
    updates: job.updates,
    website: listWebsites().find((website) => website.name === job.projectName) ?? null,
  };
}

function parseCodexProgressLine(line) {
  const normalized = line.trim().toLowerCase();

  if (!normalized) {
    return null;
  }

  if (normalized.includes("inspect") || normalized.includes("analy")) {
    return {
      phase: "implementing_requirements",
      message: "Inspecting project files and planning code changes.",
    };
  }

  if (
    normalized.includes("implement")
    || normalized.includes("apply")
    || normalized.includes("edit")
    || normalized.includes("update")
    || normalized.includes("write")
  ) {
    return {
      phase: "implementing_requirements",
      message: "Implementing requested requirements.",
    };
  }

  if (
    normalized.includes("verify")
    || normalized.includes("test")
    || normalized.includes("lint")
    || normalized.includes("build")
    || normalized.includes("playwright")
    || normalized.includes("check")
  ) {
    return {
      phase: "verifying_changes",
      message: "Verifying updates with checks and runtime validation.",
    };
  }

  if (normalized.includes("final") || normalized.includes("summary")) {
    return {
      phase: "finalizing",
      message: "Finalizing implementation summary.",
    };
  }

  return null;
}

function fail(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}

function requireApiKey() {
  const apiKey = process.env.OPENAI_API_KEY?.trim();

  if (!apiKey) {
    fail(
      "Missing `OPENAI_API_KEY` environment variable. Run the server through `npm start` or set the variable before launching it.",
      500,
    );
  }

  return apiKey;
}

function validateProjectName(projectName) {
  const value = projectName?.trim();

  if (!value) {
    fail("Project name is required.");
  }

  if (!/^[a-zA-Z0-9-_]+$/.test(value)) {
    fail("Project name must contain only letters, numbers, hyphens, or underscores.");
  }

  if (RESERVED_PROJECTS.has(value)) {
    fail(`Project name \`${value}\` is reserved.`);
  }

  return value;
}

function requirePrompt(prompt) {
  const value = prompt?.trim();

  if (!value) {
    fail("Prompt is required.");
  }

  return value;
}

function getProjectPath(projectName) {
  return path.join(WORKSPACE_DIR, projectName);
}

function isWebsiteProject(projectPath) {
  try {
    if (!statSync(projectPath).isDirectory()) {
      return false;
    }

    const directoryName = path.basename(projectPath);

    if (RESERVED_PROJECTS.has(directoryName)) {
      return false;
    }

    const packageJsonPath = path.join(projectPath, "package.json");
    const nextConfigPath = path.join(projectPath, "next.config.ts");

    if (!existsSync(packageJsonPath) || !existsSync(nextConfigPath)) {
      return false;
    }

    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    return Boolean(packageJson.dependencies?.next);
  } catch {
    return false;
  }
}

function ensureProjectExists(projectName) {
  const validatedName = validateProjectName(projectName);
  const projectPath = getProjectPath(validatedName);

  if (!existsSync(projectPath)) {
    fail(`Website \`${validatedName}\` does not exist.`, 404);
  }

  if (!isWebsiteProject(projectPath)) {
    fail(`Directory \`${validatedName}\` is not a generated website project.`, 400);
  }

  return projectPath;
}

function getCodexCommandArgs(args) {
  return process.platform === "win32" ? [codexScriptPath, ...args] : args;
}

function runCodexCli(args, options = {}) {
  const command = process.platform === "win32" ? nodeCommand : codexScriptPath;

  return spawnSync(command, getCodexCommandArgs(args), {
    encoding: "utf8",
    stdio: "pipe",
    ...options,
  });
}

function getCommandOutput(result) {
  if (result.error) {
    return result.error.message;
  }

  const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
  const stdout = typeof result.stdout === "string" ? result.stdout.trim() : "";

  return stderr || stdout || "Command failed without output.";
}

function codexLogin() {
  const apiKey = requireApiKey();
  const loginResult = runCodexCli(["login", "--with-api-key"], {
    input: `${apiKey}\n`,
  });

  if (loginResult.status !== 0) {
    fail(`Codex API key login failed. ${getCommandOutput(loginResult)}`, 500);
  }
}

function createProject(projectName) {
  const validatedName = validateProjectName(projectName);
  const projectPath = getProjectPath(validatedName);

  if (existsSync(projectPath)) {
    fail(`Website \`${validatedName}\` already exists.`, 409);
  }

  const args =
    process.platform === "win32"
      ? [
          "/d",
          "/s",
          "/c",
          "npx.cmd",
          "create-next-app@latest",
          validatedName,
          "--ts",
          "--tailwind",
          "--biome",
          "--src-dir",
          "--app",
          "--agents-md",
          "--disable-git",
          "--yes",
        ]
      : [
          "create-next-app@latest",
          validatedName,
          "--ts",
          "--tailwind",
          "--biome",
          "--src-dir",
          "--app",
          "--agents-md",
          "--disable-git",
          "--yes",
        ];

  const result = spawnSync(npxCommand, args, {
    cwd: WORKSPACE_DIR,
    encoding: "utf8",
    stdio: "pipe",
  });

  if (result.status !== 0) {
    fail(`Failed to create project \`${validatedName}\`. ${getCommandOutput(result)}`, 500);
  }

  return projectPath;
}

function buildPrompt(projectName, changeRequest) {
  return [
    `You are implementing a code change inside the \`${projectName}\` Next.js project.`,
    "Work only inside that repository.",
    "Inspect the existing code before editing anything.",
    "Follow any instructions in `AGENTS.md` and preserve the established project structure unless the request requires otherwise.",
    "Use the configured Playwright MCP server to verify user-facing behavior after your edits.",
    "If the change touches UI or UX, open the affected page with Playwright MCP, check the behavior visually, and fix any issues you observe before finishing.",
    "Explicitly verify with Playwright MCP that all key text and interactive elements are visible and readable (no white-on-white or low-contrast text/background combinations).",
    "If any text, controls, or content appears hidden, clipped, or unreadable, adjust styles and re-verify before completing the task.",
    "Implement the requested change directly, then summarize what you changed and include the Playwright MCP verification you ran.",
    `Requested change: ${changeRequest}`,
  ].join("\n");
}

async function runCodex(projectPath, projectName, changeRequest, onProgress = () => {}) {
  const tempDir = mkdtempSync(path.join(tmpdir(), "codex-website-"));
  const outputFile = path.join(tempDir, "last-message.txt");
  const command = process.platform === "win32" ? nodeCommand : codexScriptPath;
  const execArgs = [
    "exec",
    "--cd",
    projectPath,
    "--dangerously-bypass-approvals-and-sandbox",
    "--output-last-message",
    outputFile,
  ];

  if (CODEX_MODEL) {
    execArgs.push("--model", CODEX_MODEL);
  }

  execArgs.push(buildPrompt(projectName, changeRequest));

  const args = getCodexCommandArgs(execArgs);

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: WORKSPACE_DIR,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let outputBuffer = "";
    let lastProgressMessage = "";
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;
      outputBuffer += text;

      const lines = outputBuffer.split(/\r?\n/);
      outputBuffer = lines.pop() ?? "";

      for (const line of lines) {
        const progress = parseCodexProgressLine(line);

        if (progress && progress.message !== lastProgressMessage) {
          lastProgressMessage = progress.message;
          onProgress(progress);
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      rmSync(tempDir, { recursive: true, force: true });
      reject(error);
    });

    child.on("close", (code) => {
      let finalMessage = "";

      try {
        finalMessage = readFileSync(outputFile, "utf8").trim();
      } catch {
        finalMessage = "";
      }

      rmSync(tempDir, { recursive: true, force: true });

      resolve({
        code: code ?? 1,
        finalMessage,
        stderr,
        stdout,
      });
    });
  });
}

async function applyPrompt(projectName, prompt, onProgress = () => {}) {
  const validatedName = validateProjectName(projectName);
  const validatedPrompt = requirePrompt(prompt);
  const projectPath = ensureProjectExists(validatedName);

  onProgress({
    phase: "authenticating_codex",
    message: "Authenticating Codex session.",
  });
  codexLogin();
  onProgress({
    phase: "implementing_requirements",
    message: "Implementing requested requirements.",
  });
  const result = await runCodex(projectPath, validatedName, validatedPrompt, onProgress);

  if (result.code !== 0) {
    const message = result.finalMessage
      ? `Codex did not complete successfully. Final agent message: ${result.finalMessage}`
      : "Codex did not complete successfully.";
    fail(message, 500);
  }

  return {
    finalMessage: result.finalMessage,
    name: validatedName,
    path: projectPath,
  };
}

async function runCreateJob(jobId, projectName, prompt) {
  const job = getJob(jobId);

  try {
    setJobState(job, "running", "scaffolding_project", "Scaffolding a new Next.js project.");
    createProject(projectName);

    await applyPrompt(projectName, prompt, (progress) => {
      addJobUpdate(job, progress.phase, progress.message);
    });

    job.finalMessage = "Website created successfully.";
    setJobState(job, "completed", "completed", "Website created and prompt applied.");
  } catch (error) {
    job.error = error.message ?? "Job failed.";
    setJobState(job, "failed", "failed", "Job failed before completion.");
  }
}

async function runUpdateJob(jobId, projectName, prompt) {
  const job = getJob(jobId);

  try {
    setJobState(job, "running", "implementing_requirements", "Applying prompt to existing website.");

    await applyPrompt(projectName, prompt, (progress) => {
      addJobUpdate(job, progress.phase, progress.message);
    });

    job.finalMessage = "Website updated successfully.";
    setJobState(job, "completed", "completed", "Website updated successfully.");
  } catch (error) {
    job.error = error.message ?? "Job failed.";
    setJobState(job, "failed", "failed", "Job failed before completion.");
  }
}

function stopRunningSite(projectName) {
  const runningSite = runningSites.get(projectName);

  if (!runningSite) {
    return;
  }

  runningSite.process.kill();
  runningSites.delete(projectName);
}

function listWebsites() {
  return readdirSync(WORKSPACE_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => isWebsiteProject(getProjectPath(name)))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const runningSite = runningSites.get(name);

      return {
        name,
        path: getProjectPath(name),
        running: Boolean(runningSite && !runningSite.process.killed),
        url: runningSite ? `http://${WEBSITE_PUBLIC_HOST}:${runningSite.port}` : null,
        port: runningSite?.port ?? null,
      };
    });
}

function deleteWebsite(projectName) {
  const validatedName = validateProjectName(projectName);
  const projectPath = ensureProjectExists(validatedName);

  stopRunningSite(validatedName);
  rmSync(projectPath, { recursive: true, force: true });
}

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const connectionHost = "127.0.0.1";
    const socket = net.createConnection({ host: connectionHost, port });

    socket.on("connect", () => {
      socket.end();
      resolve(true);
    });

    socket.on("error", () => {
      resolve(false);
    });
  });
}

async function waitForPort(port, timeoutMs = 60000) {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    if (await isPortOpen(port)) {
      return;
    }

    await wait(500);
  }

  fail(`Timed out waiting for website server on port ${port}.`, 500);
}

async function findAvailablePort(startPort = WEBSITE_PORT_START) {
  let port = startPort;

  while (port < startPort + 200) {
    if (!(await isPortOpen(port))) {
      return port;
    }

    port += 1;
  }

  fail("Could not find an available port for the website.", 500);
}

async function startWebsite(projectName) {
  const validatedName = validateProjectName(projectName);
  const projectPath = ensureProjectExists(validatedName);
  const existing = runningSites.get(validatedName);

  if (existing && !existing.process.killed) {
    return {
      name: validatedName,
      port: existing.port,
      url: `http://${WEBSITE_PUBLIC_HOST}:${existing.port}`,
    };
  }

  const port = await findAvailablePort();
  const args =
    process.platform === "win32"
      ? [
          "/d",
          "/s",
          "/c",
          "npm.cmd",
          "run",
          "dev",
          "--",
          "--hostname",
          WEBSITE_BIND_HOST,
          "--port",
          String(port),
        ]
      : ["run", "dev", "--", "--hostname", WEBSITE_BIND_HOST, "--port", String(port)];
  const processHandle = spawn(npmCommand, args, {
    cwd: projectPath,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  processHandle.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  processHandle.on("exit", () => {
    runningSites.delete(validatedName);
  });

  runningSites.set(validatedName, {
    port,
    process: processHandle,
  });

  try {
    await waitForPort(port);
  } catch (error) {
    stopRunningSite(validatedName);
    const detail = stderr.trim();
    fail(detail || error.message, 500);
  }

  return {
    name: validatedName,
    port,
    url: `http://${WEBSITE_PUBLIC_HOST}:${port}`,
  };
}

function cleanupRunningSites() {
  for (const [name] of runningSites) {
    stopRunningSite(name);
  }
}

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/websites", (_req, res) => {
  res.json({ websites: listWebsites() });
});

app.get("/jobs/:id", (req, res, next) => {
  try {
    const job = getJob(req.params.id);
    res.json({ job: toJobResponse(job) });
  } catch (error) {
    next(error);
  }
});

app.post("/websites", (req, res, next) => {
  try {
    const name = validateProjectName(req.body?.name);
    const prompt = requirePrompt(req.body?.prompt);
    const job = createJob({ action: "create", projectName: name });

    void runCreateJob(job.id, name, prompt);
    res.status(202).json({ jobId: job.id });
  } catch (error) {
    next(error);
  }
});

app.post("/websites/:name/update", (req, res, next) => {
  try {
    const name = validateProjectName(req.params.name);
    const prompt = requirePrompt(req.body?.prompt);
    ensureProjectExists(name);
    const job = createJob({ action: "update", projectName: name });

    void runUpdateJob(job.id, name, prompt);
    res.status(202).json({ jobId: job.id });
  } catch (error) {
    next(error);
  }
});

app.delete("/websites/:name", (req, res, next) => {
  try {
    deleteWebsite(req.params.name);
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

app.post("/websites/:name/start", async (req, res, next) => {
  try {
    res.json(await startWebsite(req.params.name));
  } catch (error) {
    next(error);
  }
});

app.get(/^\/websites\/([^/]+)\/view(\/.*)?$/, async (req, res, next) => {
  try {
    const name = validateProjectName(req.params[0]);
    const site = await startWebsite(name);
    const viewPath = req.params[1] ?? "";

    res.redirect(`${site.url}${viewPath}`);
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  res.status(error.statusCode ?? 500).json({
    error: error.message ?? "Internal server error.",
  });
});

const server = app.listen(PORT, HOST, () => {
  console.log(`Website server listening on http://${PUBLIC_HOST}:${PORT}`);
});

process.on("SIGINT", () => {
  cleanupRunningSites();
  server.close(() => process.exit(0));
});

process.on("SIGTERM", () => {
  cleanupRunningSites();
  server.close(() => process.exit(0));
});
