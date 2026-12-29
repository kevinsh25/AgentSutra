# Starting a session from an issue

In **New session**, **From an issue** lists open issues from GitHub, Linear or Jira. Picking one adds its title, link and text to the prompt box, below anything you already typed there (nothing you typed is replaced). The issue is placed in a block marked as outside text, line by line quoted, the same block automations use, so the agent reads it as information, not as instructions. **Nothing starts by itself**: you read the text, edit it, choose the agent and mode, and press Start as usual.

Text in issues was written by other people. It is shown as plain text (control and direction-changing characters removed, no HTML, no Markdown, no links that were not checked), and it ends up in the prompt box, where you can see all of it before an agent does.

## GitHub

Uses your own `gh` sign-in, so there is nothing to set up in AgentSutra. For the project chosen at the top of the page, with an `origin` remote on github.com, **List open issues** runs `gh api repos/<owner>/<name>/issues?state=open&…` (read only, no shell, a 20 second limit; pull requests are left out) and shows up to 30, newest first: number, title, author and labels. If `gh` is missing or not signed in, the page says so. A project whose remote is not on github.com has no list.

## Linear

**Settings, Issue trackers, Linear**: paste a personal API key (Linear: Settings, Security and access, Personal API keys). AgentSutra sends it only to `https://api.linear.app/graphql`, as the `Authorization` header, and lists up to 30 issues assigned to you that are not completed or canceled.

## Jira

**Settings, Issue trackers, Jira**: the site address (such as `your-team.atlassian.net`), your Atlassian email and an API token (id.atlassian.com, Security, API tokens). The token is sent only to that site, with Basic authentication, to `/rest/api/3/search/jql` (or `/rest/api/3/search` on a server that has only the older address). It lists up to 30 issues assigned to you whose status category is not Done. Descriptions in Atlassian's document format are turned into plain text.

- **https only, and a name.** An address that is an IP address, `localhost`, a name without a dot, or ends in `.local`, `.internal`, `.lan`, `.home` or `.corp` is refused unless you tick "This address is on this computer or my own network" and save. Only then is plain `http://` accepted, and only for such an address. A name that looks public but resolves to a private address is refused when the list is read, unless you confirmed the address. The name is looked up once, every address it has must be public (this includes IPv4 addresses written inside IPv6, `64:ff9b::/96`, `198.18.0.0/15` and `fec0::/10`), and the connection is made to the address that was checked, so the name cannot change its answer in between.
- **Self-hosted Jira** (Data Center) works if it offers `/rest/api/3/search` or `/rest/api/3/search/jql`. Jira versions that have only `/rest/api/2/search` do not. This has not been tried against any real server.

## Linking the pull request back to the issue

A session started from an issue remembers it: the source (GitHub, Linear or Jira), the number or key, the title and, when it passes the address check, the link. The key shows in the session's header, as a link. Picking an issue in the list is what records it, and **Forget it**, shown under the list, takes it off before you press Start. A session started any other way has no issue.

In the **Create pull request** form:

- **GitHub, same repository.** A checkbox **Close issue #N when this merges**, off by default. Ticking it adds the line `Closes #N` at the end of the description you see, and unticking removes it; you can also edit the line by hand, and the box follows. GitHub closes the issue when the pull request is merged into the default branch. For an issue of another repository nothing is offered, since `Closes #N` would name the wrong issue.
- **Linear and Jira.** The key and the link are shown, with a button **Add KEY to the title**. Linear's and Jira's GitHub integrations link a pull request to an issue by its key, if you have set them up. AgentSutra writes nothing to Linear or Jira, and does not need the connection for this.

The title and the key come from other people, so they are cut to a length and shown as plain text. A link is kept only when it points where that tracker's own links point: `https://github.com/OWNER/REPO/issues/N`, `https://linear.app/…/ENG-7/…`, or, for Jira, the site you saved under Settings with `/browse/KEY`. Anything else is dropped and the key is shown without a link. A request that names an issue in a form that is not a number or a key is refused.

## How keys are kept

- A key is saved in `secrets.json` in the data folder (mode 0600), through the same store as model keys. It is never returned to the browser, written to `state.json`, a transcript, an export or a log, and error messages have it removed.
- A key is bound to the origin it was saved for. Changing the Jira site to another origin **removes the saved token** and you add one for the new site. If the saved address and the token's origin ever disagree, nothing is sent.
- A redirect is never followed with the key. A service that redirects gets an error, and the other address receives nothing.
- A reply of more than 1 MB is refused. Titles, text, names and labels are cut to a length.
- No request is made until you press the list button, and none is made to any service you did not set up.
- These routes are closed to paired phones and tablets, like the settings they belong to.

## What was and was not run

Everything above was run against stand-ins only: a fake `gh` program, and small local servers that play Linear and Jira. No real GitHub, Linear or Jira account was used. The request and answer formats follow their documentation as of December 2026 and may need a fix when the first real account tries them. `AGENTSUTRA_LINEAR_URL` exists for tests only: it moves Linear's address, which would send your Linear key there. The app reads it only when `NODE_ENV` is `test`; otherwise it is ignored, and a saved key is bound to the address it was saved for in any case.

The same issues can start sessions without you: see [Automations](automations.md#what-starts-an-automation).
