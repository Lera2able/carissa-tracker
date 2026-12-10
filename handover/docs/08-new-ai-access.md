# 8. Switching to a different AI to administer the sites (you stay the owner)

## 8.1 Give the new AI the briefing
`AGENTS.md` in the root of the tracker repo is the briefing: what each system is, how changes ship, what is confidential, the state of the 2027 rollover, and the open to-do list. Most coding assistants read it automatically. If yours does not, paste its contents as the first message. Also keep a copy of the website repo notes in `carissa/README` if you want it to cover the public site.

First message to the new AI, ready to paste:

> You are administering the Carissa Primary School website and tracker for me, Lerato Mogajane. Read AGENTS.md in the carissa-tracker repo first. Work on branches and open pull requests; I merge. Ask before touching live data, deleting anything, or changing keys. British English, short plain updates.

## 8.2 Give it the least access that works

Do not hand over your passwords or your all-powerful keys. Create separate, revocable access for the new AI and remove the old AI's access at the same time.

| System | Give the new AI | Do not give |
|---|---|---|
| GitHub | A **fine-grained personal access token** limited to the two repos (`carissa-tracker`, `carissa`): Contents read/write, Pull requests read/write, Actions read. Expiry 90 days. | Your account password, a classic token, access to your other repos |
| Supabase | A **read-only database role** for looking at data, plus applying migrations only when you say so through the dashboard or a short-lived token. Create it: `create role ai_reader login password '<random>'; grant usage on schema public to ai_reader; grant select on all tables in schema public to ai_reader;` then exclude the sensitive tables: `revoke select on carissa_teacher_registrations, carissa_learner_guardians, carissa_learner_payments, carissa_config from ai_reader;` | The `service_role` key, the database owner password, any other business's tables |
| Cloudflare | An API token scoped to **this** Pages project and Worker: Workers Scripts:Edit, Pages:Edit, Workers Routes:Edit for the one zone | The Global API Key, access to other zones |
| Worker secrets | Nothing. They are set in the dashboard by you and never shown to the AI. | `SUPABASE_SERVICE_ROLE_KEY`, `SESSION_SECRET`, `OPENAI_API_KEY` |
| E-mail | Nothing. The Worker sends it. | Your mailbox login |

## 8.3 Retire the old AI's access (same day)

- [ ] GitHub: Settings > Developer settings > revoke the old token, and Settings > Applications > remove the old AI's app
- [ ] Supabase: Account > Access Tokens > revoke; Organisation > Members: remove anyone or anything you do not use
- [ ] Cloudflare: My Profile > API Tokens > delete the old one
- [ ] Connectors or MCP servers linked to the old AI (GitHub, Supabase, Cloudflare, Google): disconnect them in that AI's settings
- [ ] Rotate anything the old AI may have seen in a conversation: the Supabase `service_role` key (then update the Worker secret and redeploy), `SESSION_SECRET`, OpenAI key. The old AI's chat history may contain keys even if you never shared them on purpose.
- [ ] Reset teacher PINs afterwards if the old AI could read them (docs/06, section 6.2)

## 8.4 Check the first week

Ask the new AI to do one small, safe change on a branch (for example a wording fix), open the pull request, and confirm: it did not push to `main`, the PR description is clear, nothing secret appears in the diff, and the site deploys after you merge. Only then give it bigger jobs from the open-items list in `AGENTS.md`.

## 8.5 Keep the briefing alive

Whenever something changes (a new term's rollover, a new table, a new rule), update `AGENTS.md` in the same pull request. It is the only memory the next AI will have.
