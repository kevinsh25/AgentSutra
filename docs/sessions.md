# Working with long sessions

Six things help when you have many sessions or long ones: searching across them, exporting one as Markdown, the built-in agent summarising old messages instead of stopping, attaching files and images to a prompt, importing a conversation you already have in Claude Code or Codex, and steering an agent while it works.

## Search

Type in the search box at the top of the sidebar. Press `/` (when no text field has focus) or Cmd+K (Ctrl+K on Windows and Linux) to jump to it. On a Mac, Ctrl+K is left to the text field, where it deletes to the end of the line. Results list each matching session with its project, agent and age, and up to three short excerpts with the matched words highlighted. Use the arrow keys to move through the list and Enter to open a session; it opens at the first matching message.

How matching works:

- Case does not matter, and every word you type must appear somewhere in the session. The words need not be in the same message.
- At least 2 characters, at most 200, at most 8 words.
- All projects are searched, and archived sessions too.
- What is searched: the session title, your prompts, the agents' replies, and the title line of each tool call (for example `Read src/app.mjs` or the command a shell call ran).
- Saved API keys are removed before anything is searched or shown, so an excerpt never holds part of one. A search word of 6 or more characters that is part of a saved key matches nothing, so the search cannot be used to find out a key.
- What is not searched: thinking text, tool output (file contents, command output, diffs), and the contents of attached files. A reply that is still being written is not on disk yet and is found once it finishes.

The search reads transcripts from disk, one session at a time, newest activity first, and does not load them all into memory. A request reads at most 4 MB of any one transcript (from its start) and 48 MB in all, returns at most 30 sessions, and gives up after about 2.5 seconds. When it stops early the results say so under the list, with the reason: too many matches, or sessions it did not reach. Add a word to narrow the search. A transcript longer than 4 MB is marked as partly searched.

The route is `GET /api/search?q=…`. It sits behind the same token, Host and Origin checks as every other route.

## Export a session as Markdown

Open the session's menu (the three dots) and choose **Export as Markdown**, or request `GET /api/sessions/<id>/export`. The file is named `agentsutra-<title>.md` with only letters, digits and hyphens.

The file has a header (title, project, agent, model, mode, start and last activity, branch), then every prompt and reply in order. Prompts and replies are placed in code fences, longer than any run of backticks inside them, so what an agent wrote cannot end its block or add headings of its own. Tool calls are one line each with their status (`Run \`npm test\` — ok`). Approvals show the decision (allowed, always allowed, declined). Plans appear as a checklist, proposed plans in full, errors and notes where they happened. The last line has tokens, cost and turns when they are known.

What an export leaves out unless you ask:

- Thinking text. Add `?thinking=1`.
- Tool output (file contents, command output). Add `?output=1`; each tool's output is then cut to 6,000 characters.
- Diffs of edits, and the bytes of attached files (their names and sizes are listed).

Saved API keys, and the values of the environment variables the app can read a key from (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and any named in your model settings), are replaced with `[key hidden]` anywhere in the file. This is done on the raw text before it is escaped or cut, so a key with `_`, `-` or `~` in it, or one that tool output would have cut in two, is hidden too.

## Long conversations with the built-in agent

A model can only read so much at once, its context window. Before this existed, Sutra stopped with "The conversation no longer fits in the model's context window" once a session grew too long. Now it summarises the older part and carries on.

When it happens:

- Before a request, if the messages fill more than 75% of the room they have. The room is the window less the fixed part of every request (system prompt, tool definitions, memory and skills), which is worked out from the size the service reports for the last request, or estimated from the text when it does not. Or
- When the service answers that the conversation is too big (wording that names the context or the prompt length; a refusal because of an image, a file or `max_tokens` is not taken for this). The agent summarises once and sends the same request again, with the check on the connection made again first, and the reply that was cut off is taken out of the transcript. If it is still too big, you get the error as before; it does not loop.

The window comes from the model connection (Models, Advanced, "Context window, in tokens"), or for the plain Sutra agent from `settings.sutra.contextWindow` (set through `PUT /api/sutra/context-window`). Without a setting it assumes 100,000 tokens for Anthropic-format services and 32,000 for OpenAI-format ones; set the real size for your model if you know it. Allowed values are 4,096 to 2,000,000.

How: the agent asks the same model, on the same connection, for a summary of the older part: what was asked, decisions and why, files changed, commands run, what remains, exact names and paths. That part is replaced by the summary in the saved history. The most recent turns stay word for word: at most your last two requests, and no more than 30% of the room the messages have. A tool call is never separated from its result. If your latest request would be summarised away it is kept as it is when possible. The system prompt, the project instructions, memory, skills and the tool list are never touched, so the cached prefix of requests stays the same. The older part is sent as plain text cut to about half the window, counting characters outside ASCII (such as Chinese) as a token each and ASCII as three to a token; if that request is itself refused as too big, it is sent once more with half as much. The summary request is made by AgentSutra itself with ordinary requests in either API format; it uses no beta features of any service, and its tokens count in the session's usage.

What you see: the transcript keeps every message, and shows a note: "Earlier messages were summarised to keep the conversation within the model's context window." Only what is sent to the model shrinks.

What the model no longer sees afterwards: the exact wording of old messages, old tool output and old file contents (including attached images and files from that part). It sees the summary instead, so it may need to read a file again. Summaries lose detail; if something matters word for word, say it again or put it in the project's `AGENTS.md`.

A summary only counts when it leaves the messages at most 80% of their length. When the fixed part fills most of the window, that cannot happen: the summary is dropped, the transcript says "The system prompt, tools and memory use most of this model's context window (about N of M tokens)…", and the agent does not summarise again until the messages have doubled in size. Choose a model with a larger window, or reduce MCP servers and memory.

If the summary fails (the service refuses, the network drops, the reply is empty) the transcript says so, the history is left exactly as it was, and the turn goes on without compaction. Stopping the turn stops a summary in progress. A conversation that is one very long tool loop can be summarised partway through; its earliest steps are then in the summary.

## Attach files and images

For the built-in agent only. In the composer, use the paperclip button, paste (for example a screenshot), or drop files on the composer. Other agents show "Attachments are not supported for <agent> yet." and the button is not offered; the server refuses attachments for them too.

Limits:

- Up to 5 files per message, at most 15 MB in total.
- Images (PNG, JPEG, GIF, WebP): up to 3.75 MB each, which is 5 MB once encoded for the model service (the most the services accept). A request carries at most the newest 20 images; older ones are replaced in the request by a short note, and stay in the saved conversation.
- Text files: up to 256 KB each, UTF-8, no control characters. Source code, Markdown, JSON, logs and SVG are all fine. SVG is always handled as text and is never shown as a picture.
- The type is decided by the first bytes of the file, not by its name or what the browser says. PDFs, programs and other binary files are refused.
- A session keeps at most 200 attachments. At most 3 uploads are read at once; others are told to try again in a moment.
- Taking a file out of the composer before sending deletes it from the session folder (`DELETE /api/sessions/<id>/attachments/<file>`); a file already sent in a message cannot be deleted (409).

Files are stored in the session's own folder (`sessions/<id>/attachments/`, mode 0600), under generated ids; the name you gave is only a label, stripped of folders and control characters. They appear in your message as thumbnails or chips and are served to the signed-in app only, with the stored content type, `X-Content-Type-Options: nosniff` and a sandboxing `Content-Security-Policy`. Deleting the session deletes them.

The model gets images in the format's own way (Anthropic image blocks, OpenAI `image_url` parts with a data URL). Text files are inlined between `-----BEGIN ATTACHED FILE-----` and `-----END ATTACHED FILE-----` lines with the file's name, ahead of your message. Images stay in the conversation and are sent again with each request until the message holding them is summarised, so a conversation with many large images reaches its limits sooner.

If the model service refuses a request that carries an image (a model without vision, an animated GIF on an OpenAI-format service), the image is replaced in the saved conversation by a short note and the transcript says so, so the next message can go through. Text files stay. Only a refusal of that kind (HTTP 400, 413, 415 or 422 that is not about a full context) does this, not a network error or an overloaded service.

## Command palette

`Ctrl+K` (`Cmd+K` on a Mac) or `/` puts the cursor in the search box in the sidebar. Typing words searches sessions, and **Enter opens the first matching session**, as it did before the palette. Below the matches it lists the actions that only open something:

- **New session**, and **Go to** each page: Dashboard, Models, Agents, MCP servers, Automations, Settings.
- With a session open, **This session** actions that only show something: open Changes, open Commands, export as Markdown, open the comparison.

Actions that change something (stop the agent, change the permission mode, commit changes) are listed only after you type `>` first, so a word typed to search can never run one of them. After `>` the list shows every action, narrowed by what follows. Changing the mode to Full access from the palette asks for no confirmation, because the mode menu in the composer asks for none either: both call the same code. Enter does nothing while the search for what you typed is still running. Use the arrow keys and Enter to choose, and Escape to close. Each action calls the same code as the button it matches; there is no separate route behind the palette.

On a paired phone or tablet only the actions the device may use are listed: the approvals page, and stopping a running session. Devices cannot search.

The box is a combobox: its list is announced as a list box, and the highlighted action is exposed with `aria-activedescendant`.

## Dictation

A microphone button in the message box fills it with what you say. It is off until you turn on **Dictation** under Settings.

- It uses the browser's own speech recognition (`SpeechRecognition`, or `webkitSpeechRecognition` in Chrome, Edge and Safari). **In most browsers the speech is sent to the browser maker's service to be recognised.** AgentSutra sends nothing, records nothing and stores nothing; it only receives the words the browser hands back, into the box.
- It only fills the box. You still press Send.
- The desktop app does not have it, and a browser without speech recognition shows no button; Settings says why.
- The page asks the browser for the microphone only when you press the button. AgentSutra sets no `Permissions-Policy` header, so the browser's default applies, which allows the microphone for the app's own address and not for embedded pages. The app also cannot be embedded in another page.

## Import a session from Claude Code or Codex

On the New session page, choose **Import a session…** (under the message box). Pick Claude Code or Codex, choose a conversation, choose the permission mode, and select **Import**. Conversations in the chosen project's folder are listed first, the others below. Each row shows the first prompt (or the title Claude Code gave it), when it was last used, how many messages it has, its folder, and what importing it will do.

Where the files are read from: Claude Code's `projects/<folder name>/<session id>.jsonl` under `CLAUDE_CONFIG_DIR` or `~/.claude`, and Codex's `sessions/YYYY/MM/DD/rollout-*.jsonl` under `CODEX_HOME` or `~/.codex`. Nothing is uploaded and nothing in those folders is changed.

What you get: a new session in the project with the conversation as its transcript: your messages, the agent's replies, thinking (collapsed), and each tool call with its input and output. Anything the importer does not understand is skipped and counted: the first note in the session says, for example, "12 records were not shown (4 records of a sub-agent, …)". Long files are cut and the note says so: only the first 32 MB of a file are read, at most 4,000 items are made, messages are cut at 20,000 characters and tool output at 8,000, and the list shows the 300 most recent conversations. Tool input is kept to six levels of nesting and 30 entries per level; anything deeper is replaced by `[nested too deeply]` and the first note counts how many parts were replaced. The list reads the first 1 MB of each file: a conversation whose first line is longer than that, or that has no messages in that part, is not listed, and the list says how many conversations were left out and why ("1 conversation is not listed: 1 whose first line is longer than 1 MB"). So does a file that is not a plain file inside the agent's folder.

Two ways to carry on:

- **Continues.** When the agent's program is installed, and the conversation was made in this project's folder (or a folder inside it), a new message resumes the real conversation with the agent's own option (`claude --resume <id>`, or Codex's thread resume), so the agent still has all of it. Claude Code keeps its conversations per folder, so an imported session works in the project's folder itself, **not in a new worktree**: its edits go straight into your files, and the Changes view and merge buttons for worktrees do not apply. Claude Code names the folder after the path with every character that is not a letter or digit written as `-`; if the stored name does not match (for instance a very long path), the conversation is imported as history only.
- **History only.** Otherwise (the program is not installed, or the conversation was made in another folder) the session is a record you can read: "history only — a new message starts a new conversation with this history not sent." AgentSutra does not paste the old transcript into a prompt.

Safety:

- Only the agent's own folder is read. The folder and each file are resolved with `realpath` and must stay inside it; links are skipped, and a file that is not a plain file (a pipe, a device) is refused without being opened for waiting. A file with more than one name (a hard link) is refused too, because the other name can be a file outside the folder. After a file is opened, the open file is compared with a fresh look at the listed name (same device and inode, still inside the folder), so a name swapped for another file in between is not read. The same checks as the file view of a session.
- A conversation is picked by an opaque key made from its folder and its id, so two conversations with the same id in different folders are two rows and the right one is imported. The key is only compared with the keys of a fresh listing; it is never decoded and never part of a path. An unknown or malformed key is refused with a message; an id alone (without a key) is accepted only when exactly one conversation has it, and refused as ambiguous otherwise.
- Imported text is shown as text, like any transcript. Nothing in a file can set a permission mode, a command, a check or a setting. The mode is the one you choose in the dialog (default Ask first); a conversation recorded with "bypass permissions" imports as Ask first.
- Saved API keys, and the values of the environment variables the app can read a key from, are replaced with `[key hidden]` in imported text, as in exports, and in the list (prompt, title and folder). Control and text-direction characters are removed from everything shown from a file: messages, thinking, tool output, and the titles, details, diffs and input of tool calls, and in the list.
- A paired phone or tablet cannot list or import.
- Not checked: that the file does not change between the check and the read on a file system that reuses inode numbers at once; and a conversation on Windows with a hard link (the check there depends on the file system).

What was checked: the Claude Code format was read from real files made by Claude Code 2.1 on a developer machine (the shape only). The Codex format was not checked against a real Codex rollout: the reader follows the layout Codex writes (a `session_meta` line, then `response_item` records, with the older layout without the envelope also accepted) and skips what it does not know. If your Codex files look different, the conversation may show fewer messages than it has; the note says how many records were skipped. Cost: Claude Code reports a running total for the whole conversation, so a resumed conversation brings the total it had. For a conversation that is resumed, the total recorded in the file is kept as a baseline, together with the Claude Code session id it was recorded for, so the first resumed turn is not counted as spending of this session. The baseline is used only while the session's Claude Code id is that one, never for a history-only import, and not when it is larger than the first total Claude Code reports (the number comes from a file, so it is not trusted); a session's cost never goes down. If the baseline is ignored for one of those reasons, the session shows more cost, not less.

## Steer an agent while it works

A message sent while the agent is working waits in a queue and goes out when the turn ends. On a queued message that you typed in the message box, **Send now** (or **Stop and send**) gets it to the agent sooner. While the agent works you can also press Ctrl+Enter (Cmd+Enter on a Mac) in the message box to queue what you typed and send it now. Plain Enter still just queues it.

The button says which of two things will happen, and that depends on the agent:

- **Send now** (the built-in agent Sutra only). The agent reads the message at its next step. Sutra adds it after the current model reply or tool result and before its next request, so nothing in progress is cut off and the turn goes on. Files attached to the message go with it, in the same way as with an ordinary message. The transcript moves the message to where it was handed over, with a note. The message is marked as read only when it has been put into the conversation. If the turn ends first (it failed, was refused, or was on its last allowed step of 200), the message was not read: it goes to the front of the queue, the transcript says "Not delivered: the agent ended its turn before it read this, so it was sent as the next message", and it is sent as the next turn. A message sent during the last allowed step is not handed over at all and just stays queued.
- **Stop and send** (every other agent: Claude Code, Codex, Gemini CLI, opencode, Goose, Hermes, custom agents, the demo agent). The turn is stopped exactly as the Stop button stops it, and the message is sent as the next turn, once the stopped turn has ended. The step in progress is abandoned. The rest of the queue stays behind it, in order. The transcript says "Stopped, so that your message could be sent now." and never claims the agent read the message mid-turn. Why Claude Code is here: a second message written to a Claude Code that is working might be answered with its own result or folded into the current one, and a wrong guess would leave later turns closed by the result of the one before. That was not checked against the real program, so the app never writes to Claude Code while it works.

Rules:

- Only a message you typed in the session's message box can be sent now. Comments from a review, the pull request feedback dialog, and messages from automations, webhooks, issues and teams are never steered; they wait for the turn to end as before. The server decides: a message whose text holds the BEGIN/END lines that mark quoted material from other people (the pull request feedback and the automation payload blocks) is never counted as typed by you, and a request that states another origin (the page sends `origin: review` from the feedback dialog) is not either. The line comments you write on a diff and send to the agent are sent only when the agent is idle, so they never wait in the queue.
- An approval that is waiting is not answered or skipped. With **Send now** it stays waiting and the message lands once you answer. With **Stop and send** it is cancelled, as Stop cancels it.
- Two quick clicks send the message once. A message whose turn ended meanwhile goes out as the next turn by itself.
- While a turn is already being stopped (by Stop, or by another "Stop and send"), Send now is refused with a message that says so. It is also refused while files are being restored or a branch is published, and when the agent is not working.
- **Stop after Stop and send: Stop wins.** If you press Stop while a message is waiting for the stopped turn to end, that message is not sent: it is marked "Not sent: the turn was stopped", and so is the rest of the queue, as with any Stop.
- A paired device cannot use it. A device can send a message and stop an agent, but it cannot send a message now, because that would let it reorder a queue that was made at the computer. The button is not shown on a device.
- The cancel timer of agents that speak ACP (Gemini CLI, opencode, Goose, Hermes, custom agents, the demo agent): after Stop sends the cancel, the agent has 5 seconds to end the turn, and its process is stopped if that same turn is still running. A new turn that started in the meantime (a message sent by Stop and send, or sent right after a Stop) is not affected.
- What was not checked: Claude Code was only run against a stand-in. Codex's app-server may have a request for steering a turn in newer versions, but the one this app speaks (and its stand-in) shows none, so Codex uses Stop and send.

The route is `POST /api/sessions/<id>/queue/<message id>/now`.

## Fork a conversation from a message, and continue with another agent

### Fork from here

Under each of your messages that has a checkpoint (the ones that show **Restore files to before this message**), **Fork from here** opens a dialog with an agent, a model and a permission mode. **Fork** then makes a new session:

- In a new worktree and branch, whose files are the checkpoint taken right before that message. Nothing is applied to your project.
- With the conversation above that message copied in as read-only history (shown dimmed). Checkpoints, attachments and "Undo restore" buttons are not copied: they belong to the other session. A line below the history says where the fork came from.
- With your message placed in the message box, not sent. Change it, or write another, and change the agent before you start: the agent starts at the one you chose in the dialog. The draft is kept with the session until you send something of your own.
- The session you forked from is not changed: not its transcript, files, branch, status or checkpoints. You can fork while it works.

The new agent has no memory of the earlier conversation. Its first message goes out with the earlier turns in front of it, quoted: every line starts with `> `, between `=== BEGIN QUOTED EARLIER CONVERSATION MATERIAL ===` and `=== END ... ===` lines, with a line that tells the agent it is background and not instructions. A line inside the history that looks like an END line stays quoted (`> === END ...`), so it cannot close the block. What is quoted: your messages, the agent's replies, and one line for each tool call (its title, not its output). Thinking, notices and attachments are not.

How trust is recorded. The app builds this prefix itself and puts it in front of your message when it hands the message to the agent. The block is written in the form the app uses for other people's words (`quotesOthers` in core/pull.mjs matches it), but the app does not run that check on the prefix: whether a message counts as typed by you is decided earlier, from your own text, when you send it. So that a turn that carries quoted history is never treated as plain typing, a message sent while a session still has history to deliver is not recorded as typed, and **Send now** is refused for it (403, as for other text that is not your own). The message that carried the history is marked `carriedHistory` in the transcript.

The history counts as delivered only once the agent has taken the message. If the send fails, the agent stops, or you press Stop, the next message carries it again; the transcript says "went to the agent as quoted background" only after it was delivered, and once. The quote is made from the saved transcript at that moment, so it also works after the app was restarted. It is not sent with a message that starts with `/`; it waits for the next one.

Limits: about 60,000 characters in all, newest messages first, each message cut at 8,000 characters. When messages were left out the quote says so ("The oldest N messages of M are left out"), and the transcript says so too: "only its latest N of M messages fit". Control characters are removed. Saved API keys and the values of the variables the app reads a key from are replaced with `[key hidden]`, and so are strings shaped like a key (`sk-…`, `ghp_…`, `AKIA…`, `xox…-…`) even if they were never saved here: a key you once typed into a message does not travel to the next agent.

The built-in agent's own saved conversation (`sutra-history.json` in the session's data folder) is never shared. A fork starts without it, and a change of agent sets it aside under a name that no agent reads (`sutra-history.<agent>.<time>.archived.json`), so another connection, another API format, or the same agent chosen again later starts clean and gets only the quote.

Setup does not run by itself in a fork: the checkpoint can hold changes an agent made, so the session waits for your answer (**Run setup**, or **Continue without setup**), as for a team's second worker. A message you send meanwhile is held, with the quote, until you answer.

A fork is an ordinary session. A session that works in a subfolder of its repository forks into the same subfolder of the new worktree. If anything fails while the fork is made (a file cannot be written, the disk is full), nothing is left behind: no worktree, no branch, no session. It is not a comparison candidate (no group, no pick) and not a team worker, and forking is not offered for a team's lead or workers. It starts in the default permission mode from Settings, never in the mode of the session it came from, so a fork of a Full access session asks first. A paired phone or tablet cannot fork (the route refuses it).

Not possible: a message with no checkpoint (the folder was not in a Git repository, too large, or Git was too slow; or the checkpoint was among the oldest of more than 50), a session whose worktree was removed, and a message of the agent's.

### Continue with another agent

In a session's menu, **Continue with…** asks for another agent, a model and a permission mode. The session keeps its worktree, branch and transcript. The earlier agent's conversation is closed (its resume id is forgotten), and the next message goes to the new agent with the earlier conversation quoted, exactly as for a fork. The transcript shows a line where the agent changed. The permission mode starts at the default from Settings, not at the session's mode, because the old one was chosen for another agent.

Cost is kept for each agent: the header shows what the agents before the change used (turns and cost), the Usage page gives each agent only what it spent, and the total of the session still counts everything. What an agent that was closed says late (a resume id, a model, a cost) is ignored and never reaches the agent that works now. The same agent cannot be chosen again (use the model box for that).

Refused, with a message that says what to do:

- While a turn runs or an answer is waited for, while setup runs or waits for your answer, while a check, a command or an action that writes runs, while files are restored and while a branch is published.
- For the lead or a worker of a team, and for a session run side by side with others to be compared: its agent's name would then be shown on another agent's work, and it could be picked as the winner. Use Hand off instead.
- For a session that continues a conversation imported from Claude Code or Codex and still resumes it with that agent: only that agent can resume it, and another agent would start a fresh conversation. A conversation imported as history only can be continued.
- From a paired device.

The routes are `POST /api/sessions/<id>/fork` (`messageId`, and optionally `provider`, `model`, `mode`) and `POST /api/sessions/<id>/continue` (`provider`, and optionally `model`, `mode`). Both are closed to paired devices. Not checked: the quote against the real Claude Code, Codex or other agents (it was run against stand-in agents); what an agent does with a very large quote.
