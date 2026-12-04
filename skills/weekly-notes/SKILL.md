---
name: weekly-notes
description: Collect the user's past-week activity (Claude Code sessions, git commits, work-related Slack DMs/threads/mentions, weekly-report context), ask the user the missing questions directly, build the weekly report JSON (same format as the weekly-report CLI) for review, and submit it with `wr submit` right after the user approves. Use when the user says "tổng hợp tuần", "weekly notes", "báo cáo tuần", "viết báo cáo tuần", or "summarize my week".
argument-hint: "[--week 2026-W47] [--days 7] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--exclude <pattern>] [--no-slack]"
allowed-tools: Bash(node:*), Bash(node "${CLAUDE_SKILL_DIR}/scripts/collect.mjs" *), Bash(wr context:*), Bash(wr schema:*), Bash(wr guide:*), Bash(wr validate:*), Bash(wr submit:*), Bash(wr show:*), Bash(wr me:*), Bash(wr reply:*), Read, Write(~/weekly-notes/*), Edit(~/weekly-notes/*), Edit(~/.config/weekly-notes.json), Write(~/.config/weekly-notes.json), AskUserQuestion, Agent, mcp__claude_ai_Slack__slack_search_public_and_private, mcp__claude_ai_Slack__slack_read_thread, mcp__claude_ai_Slack__slack_read_user_profile, mcp__slack__slack_search_public_and_private, mcp__slack__slack_read_thread, mcp__slack__slack_read_user_profile
---

# weekly-notes

Activity data → direct questions → report JSON → user approves → `wr submit`. No Markdown notes file, no separate notes-review gate. Everything goes through the `wr` CLI (do NOT use `wr report` / `wr draft`: they re-run the whole interactive wizard).

All user-facing text is in Vietnamese.

## Rule: always 5 new items, chosen by the user

`new_items` ALWAYS has **exactly 5 entries** (nhiệm vụ lớn), and the **user picks them**. Everything else is a small task (nhiệm vụ phụ) merged into `routine_summary`.

- `item_updates` is separate bookkeeping: every `open_items` entry MUST be updated (server requires it), never counted toward the 5. Work that continues an open item goes into that item's update, not into a candidate.
- Build a **candidate list** of ALL distinct pieces of work found this week that match no open item (from sessions + git + Slack), plus every `context.assignments` entry. Group fragments of the same effort into one candidate (e.g. "Refactor HTL_012 + chuẩn hoá Slack/log"). Rank by size (multi-day effort, new flow/feature, shipped/merged/deployed, cross-service, big refactor, incident root-cause).
- Let the user pick with **multi-select questions** (see "Multi-select picking" below): one option per candidate, label `<n>. <short title>` (+ " ★" for the suggested top 5, "(được giao)" for assignments), description = one-line evidence. Do NOT print the list and ask the user to type numbers. The user must end up with exactly 5 ticked across all questions; if they tick more or fewer, say how many and ask again (multi-select again, pre-telling which ones they had picked).
- Fewer than 5 candidates: show them all and ask the user for the missing task(s). Never invent a task to reach 5.
- Chosen assignment → `origin: "assigned"`, `requested_by` = the assignment's `requested_by`, `assignment_id` = its id. An assignment not chosen: tell the user it will not be reported or replied to.
- Every candidate NOT chosen → `routine_summary`: `count` = number of those tasks, `note` = short comma-separated list (≤200 chars, no per-task detail). Do not create items for them.
- `commitments`, `highlights`, `blockers` reference the 5 new items or any open item (`item_id` or `new*` ref).

## Excluding projects

The collector supports `--exclude <pattern>` (repeatable, comma-separated values allowed, e.g. `--exclude my-secret-project,scratch --exclude "~"`).
- Patterns match case-insensitively against the project (or git repo) basename; `*` is a glob (`scratch*`). `~` or `home` excludes sessions whose cwd is exactly the home directory.
- A session in a subdirectory of an excluded repo is excluded too, and excluded repos are omitted from Git activity.
- Persistent excludes live in `~/.config/weekly-notes.json` (honors `XDG_CONFIG_HOME`): `{ "exclude": ["my-secret-project", "scratch*"], "slack_server": "slack" }`. Optional `slack_server`: `"slack"` (local MCP server), `"claude_ai"` (connector) or `"off"` (no Slack); see "Slack" below. CLI excludes are added to the config; `--no-config-exclude` ignores the config for one run.
- If the user asks in chat to exclude a project permanently, edit `~/.config/weekly-notes.json` (create it if missing, keep existing entries, valid JSON only) and tell them what was added.

## Steps

### 1. Collect (silent)

```
node "${CLAUDE_SKILL_DIR}/scripts/collect.mjs" $ARGUMENTS
```

Pass `$ARGUMENTS` through unchanged (`--week 2026-W47`, `--days 7`, `--since/--until`, `--exclude …`). Default range is the last 7 days; the week label is the current ISO week (previous one on Monday/Tuesday). The script prints the digest path (`/tmp/weekly-notes-raw-<ISOweek>.md`). Read it as internal input only; do not write any notes file and do not show the digest to the user. If truncated (`…[cut]`), use what is there.

In parallel, run `wr context <ISOweek>`, `wr schema`, and `wr guide` (field meanings, questions, good/bad examples). If `wr context` fails: outside LAN → tell the user and stop; "Chưa cấu hình" → tell them to run `wr login`; 403 → email not registered.

#### Slack (in parallel with the `wr` calls)

Unless the digest says `Slack: disabled`, first choose the Slack source, in this order:
1. `slack_server` in `~/.config/weekly-notes.json`: `"slack"` → local server, `<PREFIX>` = `mcp__slack__`; `"claude_ai"` → claude.ai connector, `<PREFIX>` = `mcp__claude_ai_Slack__`; `"off"` → skip Slack (the digest already says disabled).
2. Otherwise, if the local `mcp__slack__*` tools are available in this session, use them (`<PREFIX>` = `mcp__slack__`).
3. Otherwise fall back to the claude.ai connector (`<PREFIX>` = `mcp__claude_ai_Slack__`).

Then launch ONE `general-purpose` subagent (Agent tool, description "Collect Slack work messages") with the brief below, filling `<PREFIX>` (chosen above) and `<AFTER>`/`<BEFORE>`/`<DAYS>` from the digest line `Slack: after=… before=… days=…`. It returns a compact, numbered work-only topic list; the user then picks which topics go into the report (see "Slack topic selection" below). If it answers `SLACK_UNAVAILABLE: …`, tell the user in one line how to fix it (connect the local Slack MCP server as described in the plugin README, or connect the Slack connector in claude.ai settings) and continue without Slack. `--no-slack` in `$ARGUMENTS` skips this (the collector accepts the flag).

Brief (pass as-is, with the placeholders filled in):

```
Collect the user's work-related Slack activity for a weekly report. Read-only: never send, react or edit anything.
Range: Unix seconds after=<AFTER> before=<BEFORE> (local days <DAYS>). Pass these as the `after`/`before` params of every search, and as `oldest`/`latest` ("<n>.000000") to slack_read_thread.
Tools: <PREFIX>slack_read_user_profile, <PREFIX>slack_search_public_and_private, <PREFIX>slack_read_thread. If they are missing or fail with an auth/connection error, reply only "SLACK_UNAVAILABLE: <reason>".
1. ME = user_id from slack_read_user_profile (no args).
2. Searches (filters-only queries: natural_language_query "", sort "timestamp", limit 20, include_bots false, include_context false, response_format "detailed"; follow the cursor up to 5 pages each):
   a. DMs + group DMs: channel_types "im,mpim", one search PER DAY of the range with filters "on:YYYY-MM-DD", at most 2 pages per day (a search needs at least one filter; paging the whole range only covers the last day or two when there is a lot of personal chat).
   b. Threads I took part in: filters "from:<@ME> is:thread". Collect unique (channel_id, thread_ts) from the permalinks (thread_ts=…).
   c. Mentions of me: keywords ["<@ME>"] (a filter does NOT work for mentions).
3. Read with slack_read_thread (response_format "concise", within the range) the threads from (b) and threaded results from (c), at most 15 threads, preferring those with the most of my replies or a direct question to me. For DM conversations with many messages, the search results are enough.
4. Keep ONLY work-related content: requests/questions about systems, bugs, incidents, deploys, data checks, reviews, PRs, infra, decisions, handovers, task assignments. Drop: chit-chat, food, jokes, greetings, personal matters, emoji-only/"ok"/"thanks" lines, automated bot alerts (Sentry, error-alert channels, CI), and weekly-report bot messages (they mention "weekly report fb_…"; the report already has them).
5. Group messages about the same topic (one thread or DM conversation = usually one topic). Output at most 40 lines, Vietnamese, numbered from 1 in date order, format:
   <n>. [MM-DD] <#channel | DM với <display name> | group DM> — <chủ đề>: <ai hỏi/nhờ gì → tôi đã làm/trả lời gì; trạng thái: xong / đang làm / chờ ai>
   Then one line: "Đã quét: DM <n> tin, thread <n>, mention <n>; giữ lại <n> chủ đề."
Rules: summarize, do not paste long messages; never copy secrets, passwords, tokens, customer personal data (names, phones, emails, passport); booking/ticket codes and PR links may be kept if they are the topic. Do not guess outcomes that the messages do not show; write "không rõ" instead.
```

#### Slack topic selection (before drafting)

When the Slack subagent returns a topic list (not `SLACK_UNAVAILABLE`), let the user choose what enters the report context; this keeps unneeded messages out:

- Use **multi-select questions** (see "Multi-select picking" below), one option per topic: label `<n>. <short topic>` (+ " ★" for topics that look like real work for the report: incidents, deploys, task assignments, requests you handled), description = the topic line as returned, shortened (never add details). Do NOT print the list and ask the user to type numbers.
- Topics the user explicitly asked to include (e.g. a specific thread named in `$ARGUMENTS`) are always included; tell the user in one line, do not put them in the questions.
- Only the ticked topics are used from then on (open-item mapping, candidates, routine_summary, blockers, descriptions). Unticked topics are discarded completely: do not mention them, count them in routine_summary, or use them as evidence.
- Do this as soon as the list arrives and before the candidate list in step 3, so candidates are built from selected topics only.

#### Multi-select picking

AskUserQuestion allows 1–4 questions per call and 2–4 options per question, so a pick list of N items is split:
- Chunk items in list order into questions of up to 4 options, `multiSelect: true`; never leave a question with 1 option (rebalance, e.g. 3+2 instead of 4+1). Up to 4 questions per call (16 items); more items → further calls right after, same format.
- Each question: `header` like "Slack 1/7" or "Việc 2/3"; `question` says what ticking means and the item range, e.g. "Chủ đề 1–4: tick những chủ đề đưa vào báo cáo".
- ★ in the label marks the suggestion; there is no "pick all ★" shortcut option. Unticked = not used. Free text via Other may still add notes (e.g. "gộp 16 và 17").
- Before the first call, one short line saying how many items and that ★ = suggested; no full list in chat.

If `already_submitted` is set: tell the user resubmitting overwrites v<N>, and use `wr show <ISOweek>` as the base. Relay any `open_requests` answers and open `feedback` verbatim first.

### 2. Draft internally

Map the digest onto the open items and the candidate list (rule above) and pre-fill every field the data clearly supports: `status`, `delta`, `hill`, `eta`, `outcome`, `next_step`, `description`, `kind`, `familiarity`, commitment results, blockers, highlights, routine_summary. Use exact `item_id` / `commitment_id` from the context only; new items use refs `new1`, `new2`, …

- Slack topics (selected ones only): attach each to an open item when it is clearly the same work (e.g. a VPN question → the VPN item), otherwise make it a candidate or fold it into a related one; one-off help requests answered in Slack are small tasks. Slack display names are not emails: map a person to `context.directory` only after the user confirms.
- Data rules: never invent numbers, PR numbers, links, dates, names, or reasons. Do not copy secrets or customer personal data. Ignore trivial/chit-chat sessions and excluded projects.
- Ignore sessions that are themselves weekly-report runs (invoking this skill, `wr` commands, drafting/reviewing a report): never reuse answers or drafts from them. Always start fresh; an existing `~/weekly-notes/<ISOweek>.report.json` from an earlier unsubmitted run is not a source and gets overwritten.
- Work dated before the week start (digest `Note: range includes N day(s) before …`) may have been reported last week: ask before using it.

### 3. Ask the user directly

Start with ONE short message: the open items with a one-line status guess each. Then AskUserQuestion, batched (max 4 questions per call, enum options pre-filled, recommended/pre-filled guess first, free text via "Other"):

1. Pick the 5 new items from the candidate list via multi-select (rule above; its own call(s)), then workload and need_manager.
2. Per open item, only what the data does not settle: status, delta, hill, eta, outcome (done/dropped), `appetite_decision` when `needs_appetite_decision=true`, `stuck_on` when blocked/no_progress/rework.
3. Per commitment to review: result (+ reason/note if not done).
4. Per new item: origin, requested_by (pick from `context.directory`, confirm the email; external → "external" + memo), appetite_weeks, familiarity, hill, research `question`.
5. Next-week commitments (1–5): offer concrete drafts as options; `due` within `commitment_due_range`.
6. Blockers (`since` date, blocked_by), routine_summary count if unsure.

Things the user did not confirm and the data does not prove → ask, never fill. Optional fields with nothing to say → omit.

### 4. Build + validate

Write `~/weekly-notes/<ISOweek>.report.json`, run `wr validate ~/weekly-notes/<ISOweek>.report.json` (exit 2 = errors). Fix format errors yourself; for missing-info errors and warnings with `ask_user`, ask the user (never invent details to silence a warning). Loop until no errors.

### 5. Review → submit immediately

Show the **full report JSON** in a ```json block, exactly the content of the file that will be submitted (same format as the `wr` CLI), followed by remaining warnings (if any) and a one-line count check: "Nhiệm vụ lớn (new_items): 5; item cũ cập nhật: X; nhiệm vụ phụ: N". If an assignment is included, also show the reply text that will be sent to its author.

AskUserQuestion: "Duyệt & nộp" (recommended) / "Sửa" / "Huỷ".

- **Duyệt & nộp** → immediately run `wr submit ~/weekly-notes/<ISOweek>.report.json`. Do not re-run the collector, re-ask any question, or run `wr report`. Then, if an assignment was included, `wr reply <fb_id> "<reply text shown>"`. Report the version, whether it is late, and that blockers/decisions/ADRs went to the PL/manager queue.
- **Sửa** → ask what to change (or take the user's free text), edit the file, `wr validate`, show the JSON again, and ask this same question again. Only this step repeats.
- **Huỷ** → stop; the file stays so they can run `wr submit <file>` later.

If submit fails (network/LAN): keep the file and tell the user `wr submit ~/weekly-notes/<ISOweek>.report.json`.

## Hard rules

- Never submit without an explicit "Duyệt & nộp" on the exact JSON shown in this conversation. After that approval, submit at once without further questions.
- `new_items` always has exactly 5 entries, chosen by the user from the candidate list (fewer only if the user confirmed there is no other work); open items are updated separately and never counted; every unchosen candidate goes to `routine_summary`.
- Never fabricate numbers, links, dates, names, or reasons; ask instead of guessing.
- Do not copy secrets or customer personal data.
