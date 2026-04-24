# deploy-bot

A small Vercel-hosted Hono webhook service that summarizes Vercel deployment events with Anthropic Claude and sends Telegram notifications.

## Endpoint

```text
POST /api/vercel-webhook
```

Supported Vercel webhook events:

- `deployment.succeeded`
- `deployment.error`
- `deployment.canceled`

Failure and cancellation events fetch recent Vercel deployment build events before summarization.

## Environment

Copy `.env.example` to `.env.local` for local development or set these in Vercel:

```text
VERCEL_WEBHOOK_SECRET=
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
ANTHROPIC_API_KEY=
VERCEL_TOKEN=
ANTHROPIC_MODEL=claude-3-5-haiku-latest
```

`ANTHROPIC_MODEL` is optional and defaults to `claude-3-5-haiku-latest`.

## Development

```bash
bun install
bun test
bun run typecheck
```

Run locally with Vercel's dev server:

```bash
bunx vercel dev
```

## Vercel Webhook Setup

After deploying this project to Vercel, create a Vercel webhook pointing to:

```text
https://YOUR_DEPLOY_BOT_DOMAIN.vercel.app/api/vercel-webhook
```

Subscribe it to:

- `deployment.succeeded`
- `deployment.error`
- `deployment.canceled`

Use the webhook secret shown by Vercel as `VERCEL_WEBHOOK_SECRET`.
# deploy-bot
