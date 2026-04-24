import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createApp, formatDeploymentPayload, verifyVercelSignature } from "./index";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("verifyVercelSignature", () => {
  test("accepts a valid HMAC-SHA1 signature", () => {
    const rawBody = JSON.stringify({ type: "deployment.succeeded" });
    const signature = createHmac("sha1", "secret").update(rawBody).digest("hex");

    expect(verifyVercelSignature(rawBody, signature, "secret")).toBe(true);
  });

  test("rejects an invalid signature", () => {
    expect(verifyVercelSignature("{}", "bad", "secret")).toBe(false);
  });
});

describe("formatDeploymentPayload", () => {
  test("extracts deployment fields from Vercel payloads", () => {
    const info = formatDeploymentPayload(mockPayload("deployment.succeeded"));

    expect(info).toEqual({
      eventType: "deployment.succeeded",
      projectName: "my-app",
      deploymentId: "dpl_123",
      deploymentUrl: "https://my-app-abc.vercel.app",
      dashboardUrl: "https://vercel.com/acme/my-app/abc",
      target: "production",
      commitSha: "abcdef1234567890",
      branch: "main",
    });
  });
});

describe("POST /api/vercel-webhook", () => {
  test("valid deployment.succeeded payload sends a Telegram success message", async () => {
    setEnv();
    const calls: FetchCall[] = [];
    const pending: Promise<unknown>[] = [];
    const app = createApp({
      fetcher: mockFetch(calls),
      waitUntil: (promise) => {
        pending.push(promise);
      },
    });

    const response = await app.request("/api/vercel-webhook", signedRequest(mockPayload()));
    await Promise.all(pending);

    expect(response.status).toBe(200);
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.anthropic.com/v1/messages",
      "https://api.telegram.org/bottelegram-token/sendMessage",
    ]);
    expect(JSON.parse(calls[1].init?.body as string).text).toContain("Deployment succeeded");
  });

  test("valid deployment.error payload fetches logs and sends a Telegram failure message", async () => {
    setEnv();
    const calls: FetchCall[] = [];
    const pending: Promise<unknown>[] = [];
    const app = createApp({
      fetcher: mockFetch(calls),
      waitUntil: (promise) => {
        pending.push(promise);
      },
    });

    const response = await app.request(
      "/api/vercel-webhook",
      signedRequest(mockPayload("deployment.error")),
    );
    await Promise.all(pending);

    expect(response.status).toBe(200);
    expect(calls[0].url).toContain("https://api.vercel.com/v3/deployments/dpl_123/events");
    expect(calls[1].url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[2].url).toBe("https://api.telegram.org/bottelegram-token/sendMessage");
    expect(JSON.parse(calls[2].init?.body as string).text).toContain("Deployment failed");
  });

  test("invalid signature returns 401", async () => {
    setEnv();
    const calls: FetchCall[] = [];
    const app = createApp({ fetcher: mockFetch(calls) });

    const response = await app.request("/api/vercel-webhook", {
      method: "POST",
      headers: { "x-vercel-signature": "bad" },
      body: JSON.stringify(mockPayload()),
    });

    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  test("unsupported event returns 200 with no Telegram message", async () => {
    setEnv();
    const calls: FetchCall[] = [];
    const app = createApp({ fetcher: mockFetch(calls) });

    const response = await app.request(
      "/api/vercel-webhook",
      signedRequest(mockPayload("project.created")),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ignored: true });
    expect(calls).toHaveLength(0);
  });

  test("missing env vars fail clearly on request", async () => {
    delete process.env.VERCEL_WEBHOOK_SECRET;
    const app = createApp();

    const response = await app.request("/api/vercel-webhook", {
      method: "POST",
      body: "{}",
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: "Missing required environment variables: VERCEL_WEBHOOK_SECRET",
    });
  });
});

type FetchCall = {
  url: string;
  init?: RequestInit;
};

function setEnv() {
  process.env.VERCEL_WEBHOOK_SECRET = "webhook-secret";
  process.env.TELEGRAM_BOT_TOKEN = "telegram-token";
  process.env.TELEGRAM_CHAT_ID = "chat-id";
  process.env.ANTHROPIC_API_KEY = "anthropic-key";
  process.env.VERCEL_TOKEN = "vercel-token";
  process.env.ANTHROPIC_MODEL = "test-model";
}

function signedRequest(payload: unknown) {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha1", "webhook-secret").update(body).digest("hex");

  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vercel-signature": signature,
    },
    body,
  };
}

function mockPayload(type = "deployment.succeeded") {
  return {
    type,
    payload: {
      deployment: {
        id: "dpl_123",
        name: "my-app",
        url: "my-app-abc.vercel.app",
        meta: {
          githubCommitSha: "abcdef1234567890",
          githubCommitRef: "main",
        },
      },
      links: {
        deployment: "https://vercel.com/acme/my-app/abc",
      },
      target: "production",
      projectId: "prj_123",
    },
  };
}

function mockFetch(calls: FetchCall[]): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const url = input instanceof URL ? input.toString() : input.toString();
    calls.push({ url, init });

    if (url.startsWith("https://api.vercel.com/")) {
      return Response.json([
        {
          type: "stderr",
          created: 1710000000000,
          payload: { text: "Error: build failed" },
        },
      ]);
    }

    if (url === "https://api.anthropic.com/v1/messages") {
      const body = JSON.parse(init?.body as string);
      const isFailure = String(body.messages[0].content).includes("deployment.error");
      return Response.json({
        content: [
          {
            type: "text",
            text: isFailure
              ? "❌ Deployment failed\n\nProject: my-app\nTarget: production\nCommit: abcdef1\n\nLikely cause: `pnpm build` failed.\nNext step: Check the build output.\nLogs: https://vercel.com/acme/my-app/abc"
              : "✅ Deployment succeeded\n\nProject: my-app\nTarget: production\nURL: https://my-app-abc.vercel.app\nCommit: abcdef1\n\nSummary: The production deployment completed successfully.",
          },
        ],
      });
    }

    if (url.startsWith("https://api.telegram.org/")) {
      return Response.json({ ok: true });
    }

    return Response.json({ ok: false }, { status: 404 });
  };
}
