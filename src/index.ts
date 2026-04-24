import { waitUntil as vercelWaitUntil } from "@vercel/functions";
import { Hono } from "hono";
import { createHmac, timingSafeEqual } from "node:crypto";

const SUPPORTED_EVENTS = new Set([
  "deployment.succeeded",
  "deployment.error",
  "deployment.canceled",
]);

const FAILURE_EVENTS = new Set(["deployment.error", "deployment.canceled"]);
const MAX_TELEGRAM_LENGTH = 3900;
const MAX_LOG_CHARS = 12000;

type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type WaitUntil = (promise: Promise<unknown>) => void | undefined;

type RuntimeEnv = {
  VERCEL_WEBHOOK_SECRET: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_CHAT_ID: string;
  ANTHROPIC_API_KEY: string;
  VERCEL_TOKEN: string;
  ANTHROPIC_MODEL: string;
};

type DeploymentInfo = {
  eventType: string;
  projectName: string;
  deploymentId: string;
  deploymentUrl: string | null;
  dashboardUrl: string | null;
  target: string;
  commitSha: string | null;
  branch: string | null;
};

type CreateAppOptions = {
  fetcher?: Fetcher;
  waitUntil?: WaitUntil;
};

class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const app = createApp();

export function createApp(options: CreateAppOptions = {}) {
  const fetcher = options.fetcher ?? fetch;
  const waitUntil = options.waitUntil ?? vercelWaitUntil;
  const app = new Hono();

  app.get("/", (c) => c.text("deploy-bot is running"));

  app.post("/api/vercel-webhook", async (c) => {
    const rawBody = await c.req.text();
    const signature = c.req.header("x-vercel-signature");

    let webhookSecret: string;
    try {
      webhookSecret = requireEnv(["VERCEL_WEBHOOK_SECRET"]).VERCEL_WEBHOOK_SECRET;
    } catch (error) {
      return configErrorResponse(error);
    }

    if (!verifyVercelSignature(rawBody, signature, webhookSecret)) {
      return c.json({ ok: false, error: "Invalid Vercel signature" }, 401);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    const eventType = getEventType(payload);
    if (!SUPPORTED_EVENTS.has(eventType)) {
      return c.json({ ok: true, ignored: true });
    }

    let env: RuntimeEnv;
    try {
      env = getRuntimeEnv();
    } catch (error) {
      return configErrorResponse(error);
    }

    const deployment = formatDeploymentPayload(payload);
    const processing = processDeploymentEvent(payload, deployment, env, fetcher).catch(
      (error) => {
        console.error("deploy-bot processing failed", safeErrorMessage(error));
      },
    );

    waitUntil(processing);
    return c.json({ ok: true });
  });

  app.notFound((c) => c.json({ ok: false, error: "Not found" }, 404));

  return app;
}

export function verifyVercelSignature(
  rawBody: string,
  signature: string | undefined | null,
  secret: string,
) {
  if (!signature || !secret) {
    return false;
  }

  const normalizedSignature = signature.startsWith("sha1=")
    ? signature.slice("sha1=".length)
    : signature;
  const expectedSignature = createHmac("sha1", secret).update(rawBody).digest("hex");

  const received = Buffer.from(normalizedSignature, "hex");
  const expected = Buffer.from(expectedSignature, "hex");

  if (received.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(received, expected);
}

export function formatDeploymentPayload(payload: unknown): DeploymentInfo {
  const record = asRecord(payload);
  const body = asRecord(record.payload);
  const deployment = asRecord(body.deployment ?? record.deployment);
  const project = asRecord(body.project ?? deployment.project ?? record.project);
  const links = asRecord(body.links ?? record.links);
  const meta = asRecord(deployment.meta ?? body.meta ?? record.meta);

  const eventType = getEventType(payload);
  const deploymentUrl = normalizeDeploymentUrl(
    stringValue(deployment.url) ?? stringValue(body.url) ?? stringValue(record.url),
  );

  return {
    eventType,
    projectName:
      stringValue(project.name) ??
      stringValue(body.projectName) ??
      stringValue(deployment.name) ??
      "unknown",
    deploymentId:
      stringValue(deployment.id) ??
      stringValue(body.deploymentId) ??
      stringValue(record.deploymentId) ??
      "unknown",
    deploymentUrl,
    dashboardUrl:
      stringValue(links.deployment) ??
      stringValue(body.dashboardUrl) ??
      stringValue(record.dashboardUrl) ??
      null,
    target:
      stringValue(body.target) ??
      stringValue(deployment.target) ??
      stringValue(record.target) ??
      "unknown",
    commitSha:
      stringValue(meta.githubCommitSha) ??
      stringValue(meta.gitCommitSha) ??
      stringValue(meta.commitSha) ??
      stringValue(body.commitSha) ??
      null,
    branch:
      stringValue(meta.githubCommitRef) ??
      stringValue(meta.gitBranch) ??
      stringValue(meta.branch) ??
      stringValue(body.gitBranch) ??
      null,
  };
}

export async function fetchVercelDeploymentLogs(
  deploymentId: string,
  vercelToken: string,
  fetcher: Fetcher = fetch,
) {
  if (!deploymentId || deploymentId === "unknown") {
    return "";
  }

  const url = new URL(
    `https://api.vercel.com/v3/deployments/${encodeURIComponent(deploymentId)}/events`,
  );
  url.searchParams.set("limit", "100");
  url.searchParams.set("direction", "backward");
  url.searchParams.set("builds", "1");

  const response = await fetcher(url, {
    headers: {
      authorization: `Bearer ${vercelToken}`,
    },
  });

  if (!response.ok) {
    return `Could not fetch Vercel deployment logs: ${response.status} ${response.statusText}`;
  }

  const data = await response.json();
  const events = Array.isArray(data) ? data : [];

  return events
    .slice()
    .reverse()
    .map(formatVercelLogEvent)
    .filter(Boolean)
    .join("\n")
    .slice(-MAX_LOG_CHARS);
}

export async function summarizeWithAI(
  deployment: DeploymentInfo,
  logs: string,
  env: Pick<RuntimeEnv, "ANTHROPIC_API_KEY" | "ANTHROPIC_MODEL">,
  fetcher: Fetcher = fetch,
) {
  const response = await fetcher("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: env.ANTHROPIC_MODEL,
      max_tokens: 300,
      system:
        "Write concise, Telegram-friendly Vercel deployment notifications. Use the requested fields, keep it short, and do not include secrets.",
      messages: [
        {
          role: "user",
          content: buildAiPrompt(deployment, logs),
        },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`Anthropic request failed: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  const text = extractAnthropicText(data);
  if (!text) {
    throw new Error("Anthropic response did not include text output");
  }

  return text.trim();
}

export async function sendTelegramMessage(
  text: string,
  env: Pick<RuntimeEnv, "TELEGRAM_BOT_TOKEN" | "TELEGRAM_CHAT_ID">,
  fetcher: Fetcher = fetch,
) {
  const response = await fetcher(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_CHAT_ID,
        text: text.slice(0, MAX_TELEGRAM_LENGTH),
        disable_web_page_preview: true,
      }),
    },
  );

  if (!response.ok) {
    throw new Error(`Telegram sendMessage failed: ${response.status} ${response.statusText}`);
  }
}

async function processDeploymentEvent(
  payload: unknown,
  deployment: DeploymentInfo,
  env: RuntimeEnv,
  fetcher: Fetcher,
) {
  const logs = FAILURE_EVENTS.has(getEventType(payload))
    ? await fetchVercelDeploymentLogs(deployment.deploymentId, env.VERCEL_TOKEN, fetcher)
    : "";

  let summary: string;
  try {
    summary = await summarizeWithAI(deployment, logs, env, fetcher);
  } catch (error) {
    summary = fallbackSummary(deployment, logs, error);
  }

  await sendTelegramMessage(summary, env, fetcher);
}

function buildAiPrompt(deployment: DeploymentInfo, logs: string) {
  return [
    "Create exactly one Telegram message for this Vercel deployment event.",
    "",
    `Event: ${deployment.eventType}`,
    `Project: ${deployment.projectName}`,
    `Target: ${deployment.target}`,
    `Deployment ID: ${deployment.deploymentId}`,
    `Deployment URL: ${deployment.deploymentUrl ?? "unknown"}`,
    `Dashboard URL: ${deployment.dashboardUrl ?? "unknown"}`,
    `Commit SHA: ${deployment.commitSha ?? "unknown"}`,
    `Branch: ${deployment.branch ?? "unknown"}`,
    "",
    "Style:",
    "- Successful deployments start with: ✅ Deployment succeeded",
    "- Failed deployments start with: ❌ Deployment failed",
    "- Canceled deployments start with: ⚠️ Deployment canceled",
    "- Include Project, Target, URL when available, Commit when available.",
    "- For failures, include Likely cause, Next step, and Logs.",
    "- Keep it under 1200 characters.",
    "",
    logs ? `Recent Vercel logs:\n${logs}` : "Recent Vercel logs: none",
  ].join("\n");
}

function fallbackSummary(deployment: DeploymentInfo, logs: string, error: unknown) {
  const header =
    deployment.eventType === "deployment.succeeded"
      ? "✅ Deployment succeeded"
      : deployment.eventType === "deployment.canceled"
        ? "⚠️ Deployment canceled"
        : "❌ Deployment failed";

  const lines = [
    header,
    "",
    `Project: ${deployment.projectName}`,
    `Target: ${deployment.target}`,
  ];

  if (deployment.deploymentUrl) {
    lines.push(`URL: ${deployment.deploymentUrl}`);
  }

  if (deployment.commitSha) {
    lines.push(`Commit: ${shortSha(deployment.commitSha)}`);
  }

  if (deployment.eventType === "deployment.succeeded") {
    lines.push("", "Summary: The deployment completed successfully.");
  } else {
    lines.push(
      "",
      `Likely cause: AI summary unavailable (${safeErrorMessage(error)}).`,
      logs ? `Next step: Check the recent Vercel build logs.` : "Next step: Open the deployment in Vercel and inspect the build logs.",
    );
    if (deployment.dashboardUrl) {
      lines.push(`Logs: ${deployment.dashboardUrl}`);
    }
  }

  return lines.join("\n");
}

function getRuntimeEnv(): RuntimeEnv {
  const env = requireEnv([
    "VERCEL_WEBHOOK_SECRET",
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_CHAT_ID",
    "ANTHROPIC_API_KEY",
    "VERCEL_TOKEN",
  ]);

  return {
    ...env,
    ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL || "claude-3-5-haiku-latest",
  };
}

function requireEnv<const T extends readonly string[]>(keys: T): Record<T[number], string> {
  const missing = keys.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    throw new ConfigError(`Missing required environment variables: ${missing.join(", ")}`);
  }

  return Object.fromEntries(keys.map((key) => [key, process.env[key] as string])) as Record<
    T[number],
    string
  >;
}

function configErrorResponse(error: unknown) {
  const message = error instanceof ConfigError ? error.message : "Configuration error";
  return Response.json({ ok: false, error: message }, { status: 500 });
}

function getEventType(payload: unknown) {
  const record = asRecord(payload);
  const type = stringValue(record.type) ?? stringValue(record.event);

  if (type?.startsWith("deployment-")) {
    return type.replace("deployment-", "deployment.");
  }

  return type ?? "unknown";
}

function formatVercelLogEvent(event: unknown) {
  const record = asRecord(event);
  const payload = asRecord(record.payload);
  const type = stringValue(record.type) ?? "event";
  const created = numberValue(record.created);
  const timestamp = created ? new Date(created).toISOString() : null;
  const text =
    stringValue(payload.text) ??
    stringValue(payload.message) ??
    stringValue(payload.name) ??
    compactJson(payload);

  return [timestamp, type, text].filter(Boolean).join(" ");
}

function extractAnthropicText(data: unknown) {
  const record = asRecord(data);
  const output = Array.isArray(record.content) ? record.content : [];
  const pieces: string[] = [];

  for (const item of output) {
    const itemRecord = asRecord(item);
    const text = stringValue(itemRecord.text);
    if (text) {
      pieces.push(text);
    }
  }

  return pieces.join("\n").trim();
}

function normalizeDeploymentUrl(value: string | null) {
  if (!value) {
    return null;
  }

  return value.startsWith("http://") || value.startsWith("https://")
    ? value
    : `https://${value}`;
}

function shortSha(sha: string) {
  return sha.slice(0, 7);
}

function safeErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function compactJson(value: unknown) {
  return JSON.stringify(value).slice(0, 500);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numberValue(value: unknown) {
  return typeof value === "number" ? value : null;
}

export default app;
