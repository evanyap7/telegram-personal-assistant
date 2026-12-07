# EGO: Everything Gets Optimized

**My money and training coach in one Telegram chat.** Type or send a voice note and EGO logs the expense, splits the bill, paces the budget and coaches the lift. No app switching, no forms.

Built solo as a serverless bot: Next.js, TypeScript, Claude (Haiku, Sonnet, Opus), Vercel AI SDK, on Vercel, with Google Sheets and Gmail as the backend.

Calendar, to-dos, reminders, email, notes and web lookups used to live here too. They moved to [Muse](docs/MUSE.md), Meta's desktop agent, which works inside those apps directly. EGO now does only what Muse can't: my ledger, my budgets and my 90-day programme.

```mermaid
flowchart LR
    U["Text, voice or photo<br/>in Telegram"] --> F{"Slash command,<br/>button or<br/>'100 x 5'?"}
    F -- yes --> T
    F -- no --> O["Sonnet<br/>orchestrator"]
    O -. hard cases .-> X["Opus"]
    O --> T["Typed tools<br/>finance agent · workout agent<br/>splits · subscriptions · sync"]
    T --> G[("Google Sheets<br/>Gmail (read-only)")]
    T --> R["Reply with<br/>undo button"]
    O -. calendar, to-dos, email .-> M["'That's one<br/>for Muse'"]
```

> *"log lunch $14 and split the $60 dinner with Sam"* → two tool calls, one message, both undoable.

## What it does

| | |
| --- | --- |
| 💸 **Finance** | Apple Pay taps and DBS PayLah!/Grab emails auto-log and auto-categorise (Haiku reads the receipts). Receipt and statement photos log one or many transactions. 15+ currencies, budgets with category caps and pacing alerts, CSV export. |
| 🤝 **Splits & subscriptions** | Bill splitting with tip and GST and an IOU ledger. Subscriptions (typed, or read off an iOS Subscriptions screenshot) log themselves as expenses on each renewal date. |
| 🏋️ **Workout coach** | Reads today's session from a 90-day powerlifting programme, walks me through it set by set, and starts a rest timer after every set. Log with `100 x 5`, or swap, add and drop exercises in plain language, for today or for good. |
| ☀️ **Briefs** | Morning: today's PH3 session and budget pacing. Evening: today's spend and budget left. Sunday: weekly spending report. |
| 🗂️ **Portfolio approvals** | My portfolio site drafts pages for new GitHub projects as draft pull requests, then asks EGO. I get the summary in Telegram with Approve, Reject, Edit and Open preview buttons. Approve squash-merges the PR, Reject closes it, and Edit takes a note and asks for a redraft (up to 3 times). Unanswered drafts expire after 7 days. |

Anything else (a meeting, a reminder, an email) gets a one-line pointer to Muse instead of a guess.

## Design choices

- **Fast where it can be.** Slash commands, buttons, cron jobs and plain `weight x reps` logging skip the model entirely.
- **Safe by design.** Single-user: anyone but the owner is ignored before any Sheets call. Verified webhooks, Zod-validated tool inputs, confirmation tokens for destructive actions, soft deletes and an undo button on every change. Gmail access is read-only.
- **Cost-aware.** Haiku parses receipts, Sonnet orchestrates, Opus is the last resort. `/credits` warns at 10% and 5% balance.
- **Stateless.** State lives in Google Sheets, so it runs happily on cold-start serverless functions.

## Run your own

1. `npm install`, copy the variables below into `.env.local` and Vercel.
2. Deploy to Vercel and point the Telegram webhook at `/api/telegram`.
3. Schedule the crons (Vercel Cron or [cron-job.org](https://cron-job.org)), each called with `Authorization: Bearer <CRON_SECRET>`.

<details>
<summary>Environment variables</summary>

| Group | Variables |
| --- | --- |
| Telegram | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_ALLOWED_USER_ID` |
| Google | `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_PRIVATE_KEY`, `GOOGLE_SHEET_ID`, `GOOGLE_WORKOUT_SHEET_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` |
| AI | `ANTHROPIC_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` (voice notes only) |
| Other | `CRON_SECRET`, `APPLE_WALLET_SECRET`, `GMAIL_PUBSUB_TOPIC` |
| Portfolio approvals | `EGO_WEBHOOK_SECRET` (verifies the signed `/api/portfolio-draft` request), `GITHUB_PORTFOLIO_TOKEN` (fine-grained token limited to the portfolio repo), `PORTFOLIO_REPO` (`owner/name`) |
| Optional | `MEMORY_ENCRYPTION_KEY`, `MONTHLY_BUDGET`, `EGO_EVAL_MODEL` (eval script only) |

No longer used after the Muse split, safe to delete: `GOOGLE_CALENDAR_ID_PERSONAL`, `GOOGLE_CALENDAR_ID_WORK`, `PERPLEXITY_API_KEY`, `EGO_APP_TOKEN`, `EGO_APP_SECRET`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `EGO_ORCHESTRATOR`.

Setup guides: [Apple Wallet](APPLE_WALLET_SETUP.md), [Gmail push](GMAIL_PUSH_SETUP.md), [Muse](docs/MUSE.md).
</details>

<details>
<summary>Cron schedule (UTC)</summary>

| Endpoint | Schedule | Purpose |
| --- | --- | --- |
| `/api/cron/briefing?type=morning` | `0 0 * * *` | Morning brief (training + budget) |
| `/api/cron/briefing?type=evening` | `0 14 * * *` | Evening money recap |
| `/api/cron/briefing?type=weekly` | `0 13 * * 0` | Weekly spending report |
| `/api/cron/renew-gmail-watch` | `0 2 * * *` | Renew the Gmail push watch |
| `/api/cron/rest-timer` | `* * * * *` | Workout rest-over pings |
| `/api/cron/recurring` | `0 1 * * *` | Log due subscriptions |
| `/api/cron/cleanup` | `0 16 * * *` | Prune expired actions and logs, expire portfolio drafts |

`/api/cron/calendar-reminders` is gone: delete its cron-job.org job.
</details>

<details>
<summary>Commands and tests</summary>

`/menu` `/gym` `/workoutday` `/rest` `/finance` `/budget` `/split` `/owed` `/recurring` `/sync` `/export` `/undo` `/credits`. Everything also works as plain language.

```bash
npm run check           # tsc, eslint and every offline suite (the pre-commit hook runs this)
npm run test:ego        # orchestrator
npm run eval:ego        # routing accuracy vs live model (-- --dry-run for offline)
npm run bench:parallel  # parallel receipt sync; results in docs/benchmarks.md
```
</details>

## AI assistance

I built this with AI coding assistants, including Claude Code. The instructions they work from are in `CLAUDE.md` and `AGENTS.md`, and the tests are how I check their work.

## License

The code is [MIT](LICENSE).
