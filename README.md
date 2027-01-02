# EGO: Everything Gets Optimized

**My money and training coach in one Telegram chat.** Type or send a voice note and EGO logs the expense, splits the bill, paces the budget and coaches the lift. No app switching, no forms.

Built solo as a serverless bot: Next.js, TypeScript, Claude (Haiku, Sonnet, Opus), Vercel AI SDK, on Vercel, with Google Sheets and Gmail as the backend.

```mermaid
flowchart LR
    U["Text, voice or photo<br/>in Telegram"] --> F{"Slash command,<br/>button or<br/>'100 x 5'?"}
    F -- yes --> T
    F -- no --> O["Sonnet<br/>orchestrator"]
    O -. if Sonnet fails .-> X["Opus"]
    O --> T["Typed tools<br/>finance agent · workout agent<br/>splits · subscriptions · sync"]
    T --> G[("Google Sheets<br/>Gmail (read-only)")]
    T --> R["Reply with<br/>undo button"]
    O -. calendar, to-dos, email .-> M["'That's one<br/>for Muse'"]
```

> *"log lunch $14 and split the $60 dinner with Sam"* → two tool calls, one message.

## What it does

| | |
| --- | --- |
| 💸 **Finance** | Apple Pay taps and DBS PayLah!/Grab emails log and categorise themselves (Haiku reads the emails). Receipt and statement photos log one or many transactions. 15+ currencies, budgets with category caps and pacing alerts, CSV export. A nightly sweep retries any payment email that failed to log and tells me about the ones it still can't read. A bank or card statement sent as a PDF is checked against the ledger: rows that are missing or have a different amount come back with one-tap Add and Fix buttons, and nothing is written until I tap. |
| 🤝 **Splits & subscriptions** | Bill splitting with tip and GST, and an IOU ledger. Subscriptions (typed, or read off an iOS Subscriptions screenshot) log themselves as expenses on each renewal date. |
| 🏋️ **Workout coach** | Reads today's session from a 90-day powerlifting programme, walks me through it set by set, and starts a rest timer after every set. Log with `100 x 5`, or swap, add and drop exercises in plain language, for today or for good. |
| ☀️ **Briefs** | Morning: today's session and budget pacing. Evening: today's spend and budget left. Sunday: weekly spending report, with a count of payment emails seen and logged. |
| 🗂️ **Portfolio approvals** | My portfolio site drafts pages for new GitHub projects as draft pull requests, then asks EGO. I get the summary in Telegram with Approve, Reject, Edit and Open preview buttons. Approve squash-merges the PR, Reject closes it, and Edit takes a note and asks for a redraft (up to 3 times). Unanswered drafts expire after 7 days. |

Anything else (a meeting, a reminder, an email) gets a one-line pointer to Muse instead of a guess.

## Before Muse, and after

I started EGO on 31 August 2026, a few weeks before Meta's Muse agent [came to the Mac](https://techcrunch.com/2026/09/18/metas-muse-hits-mac-letting-the-ai-take-actions-on-your-computer/). I had no agent that could act on my calendar, inbox and to-do list for me, so EGO did it all from Telegram: Google Calendar events and screenshots of invites, to-dos with reminders and nags, recurring chores, Gmail triage and drafts, remembered notes, web search through Perplexity, and a booking flow that let friends find a free slot with me.

Once Muse was on my Mac, half of that was duplicated. Muse works inside Calendar, Mail and Reminders directly, so I sorted every EGO feature by one question: **does Muse already do this, or does it depend on data only EGO keeps?**

| Moved to Muse | Stayed in EGO | Dropped |
| --- | --- | --- |
| Calendar, including events from screenshots | Expenses, budgets, receipts, PayLah/Grab/Apple Pay sync | Friend scheduling |
| To-dos, reminders and recurring chores | Bill splits, IOUs and subscriptions | The `/ego` avatar web app and push notifications |
| Email triage and drafts | The 90-day programme, workout logging and rest timer | Perplexity web search |
| Notes I asked it to remember | Daily and weekly briefs, now money and training only | |
| | Portfolio draft approvals | |

What stayed is what lives in my Sheets ledger and training programme or runs on a schedule, which Muse can't reach.

The handoff runs both ways:

- **EGO hands off.** The orchestrator has no calendar, to-do or email tools any more. Ask for one and it says in one line that Muse handles it now. If the same message also has a money or training part, it does that part first.
- **Muse hands back.** [docs/MUSE.md](docs/MUSE.md) holds the setup steps and the instructions I pasted into Muse: my calendar, to-do and email rules, and a rule to send money and workout requests back to EGO. One more rule protects EGO's sync: Muse must never archive, delete or mark as read the DBS, PayLah and Grab emails EGO reads.

The split removed about 17,000 lines. Gmail access dropped to read-only, Google Calendar access went away, and EGO now answers only me.

## Design choices

- **Fast where it can be.** Slash commands, buttons, cron jobs and plain `weight x reps` logging skip the model entirely.
- **Safe by design.** Single-user: anyone but the owner is ignored before any Sheets call. Verified webhooks, Zod-validated tool inputs, a confirmation step before a transaction is deleted from the menu, soft deletes, and an undo button on logged, edited and deleted transactions, logged workouts and recurring runs. Gmail access is read-only.
- **Cost-aware.** Haiku reads the payment emails, Sonnet orchestrates and reads photos, and Opus steps in only when Sonnet fails. `/credits` warns at 10% and 5% of the Claude balance left.
- **Stateless.** State lives in Google Sheets, so it runs happily on cold-start serverless functions.

## Run your own

1. `npm install`, then copy the variables below into `.env.local` and Vercel.
2. Deploy to Vercel and point the Telegram webhook at `/api/telegram`.
3. Schedule the crons (Vercel Cron or [cron-job.org](https://cron-job.org)), each called with `Authorization: Bearer <CRON_SECRET>`.

<details>
<summary>Environment variables</summary>

| Group | Variables |
| --- | --- |
| Telegram | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_ALLOWED_USER_ID` |
| Google | `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_PRIVATE_KEY`, `GOOGLE_SHEET_ID`, `GOOGLE_WORKOUT_SHEET_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` |
| AI | `ANTHROPIC_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` (voice notes only) |
| Payment sync | `APPLE_WALLET_SECRET`, `GMAIL_PUBSUB_TOPIC` |
| Portfolio approvals | `EGO_WEBHOOK_SECRET` (verifies the signed `/api/portfolio-draft` request), `GITHUB_PORTFOLIO_TOKEN` (fine-grained token limited to the portfolio repo), `PORTFOLIO_REPO` (`owner/name`) |
| Other | `CRON_SECRET` |
| Optional | `MONTHLY_BUDGET`, `BUDGET_START_MONTH`, `GMAIL_WEBHOOK_SECRET` (defaults to `APPLE_WALLET_SECRET`), `GOOGLE_GMAIL_USER`, `MEMORY_ENCRYPTION_KEY`, `EGO_EVAL_MODEL` (eval script only) |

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
| `/api/cron/sweep-receipts` | `0 12 * * *` | Retry payment emails that failed to log, and report any that still can't be read |
| `/api/cron/cleanup` | `0 16 * * *` | Prune expired actions and logs, expire portfolio drafts |
</details>

<details>
<summary>Commands and tests</summary>

`/menu` `/gym` `/workoutday` `/rest` `/finance` `/budget` `/split` `/owed` `/recurring` `/sync` `/export` `/undo` `/credits`. Everything also works as plain language.

```bash
npm run check           # tsc, eslint and the 14 offline test suites (the pre-commit hook runs this)
npm run test:ego        # orchestrator
npm run eval:ego        # routing accuracy vs live model (-- --dry-run for offline)
npm run bench:parallel  # parallel receipt sync; results in docs/benchmarks.md
```
</details>

## AI assistance

I built this with AI coding assistants, including Claude Code. The instructions they work from are in `CLAUDE.md` and `AGENTS.md`, and the tests are how I check their work.

## License

The code is [MIT](LICENSE).
