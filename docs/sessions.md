# Working with long sessions

Four things help when you have many sessions or long ones: searching across them, exporting one as Markdown, the built-in agent summarising old messages instead of stopping, and attaching files and images to a prompt.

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

