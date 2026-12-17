// Routes for "From an issue": the open issues of the project's GitHub repository (through gh), and the Linear and Jira
// connections. Owner only: none of these is in DEVICE_ROUTES, so a paired device is refused.
import { checkKey, checkSite, jiraIssues, linearIssues, linearUrl, originOf, redact, secretId } from '../issues.mjs';
import { createSecrets } from '../secrets.mjs';
import { externalBlock, listIssues } from '../triggers.mjs';
import { HttpError, record } from '../util.mjs';

// What goes into the prompt box when an issue is picked: the person's own line, then the issue as quoted outside text, the same block that
// automations use, so that the agent reads it as information and not as instructions.
const withPrompt = (source, issue) => ({ ...issue, prompt: 'Work on this issue.\n\n' + externalBlock(source + ' issue ' + issue.ref, issue.title + (issue.url ? '\n' + issue.url : '') + (issue.body ? '\n\n' + issue.body : ''), 8000) });

export async function issueRoutes({ method, parts, url, body, store }) {
  if (parts[0] !== 'issues' && parts[0] !== 'integrations') return undefined;
  const secrets = createSecrets(store.root);
  const settings = store.state.settings;
  const connections = () => (settings.integrations ??= {});
  const name = parts[1];
  const publicView = () => {
    const { jira = {} } = connections();
    return { linear: { connected: secrets.has(secretId('linear')) },
      jira: { site: jira.site || '', email: jira.email || '', allowLocal: !!jira.allowLocal, connected: !!jira.site && !!jira.email && secrets.has(secretId('jira')) && jira.keyOrigin === originOf(jira.site) } };
  };

  if (parts[0] === 'integrations') {
    if (method === 'GET' && parts.length === 1) return { body: publicView() };
    if (!['linear', 'jira'].includes(name) || parts.length !== 2) return undefined;
    if (method === 'DELETE') {
      secrets.remove(secretId(name));
      delete connections()[name];
      store.save();
      return { body: publicView() };
    }
    if (method !== 'PUT') return undefined;
    if (!record(body)) throw new HttpError(400, 'Expected a JSON object.');
    const key = body.key === undefined || body.key === '' ? undefined : checkKey(body.key);
    let keyRemoved = false;
    if (name === 'linear') {
      if (key === undefined) throw new HttpError(400, 'Paste your Linear API key.');
      secrets.set(secretId('linear'), key);
      connections().linear = { keyOrigin: originOf(linearUrl()) };
    } else {
      const old = connections().jira || {};
      const email = typeof body.email === 'string' ? body.email.trim() : old.email || '';
      if (!email || email.length > 200 || /[\s:\u0000-\u001f]/.test(email) || !email.includes('@')) throw new HttpError(400, 'Type the email address of your Atlassian account.');
      const checked = checkSite(body.site ?? old.site, body.confirmLocal === true);
      // A token belongs to the site it was saved for. Another site would receive it, so it is dropped and the person adds one.
      const moved = !!old.keyOrigin && old.keyOrigin !== checked.origin;
      if (moved && secrets.remove(secretId('jira'))) keyRemoved = true;
      if (key === undefined && !moved && !secrets.has(secretId('jira'))) throw new HttpError(400, 'Paste an Atlassian API token.');
      if (key !== undefined) secrets.set(secretId('jira'), key);
      connections().jira = { site: checked.site, email, allowLocal: checked.local, keyOrigin: checked.origin };
    }
    store.save();
    return { body: { ...publicView(), ...(keyRemoved ? { keyRemoved: true } : {}) } };
  }

  // ---- the lists ----
  if (method !== 'GET' || parts.length !== 2) return undefined;
  const fail = message => ({ body: { issues: [], error: message } });
  if (name === 'github') {
    const project = store.state.projects.find(entry => entry.id === url.searchParams.get('project'));
    if (!project) throw new HttpError(400, 'Choose a project first.');
    const got = await listIssues(project.path);
    if (got.error) return fail(got.error);
    return { body: { source: 'github', repo: got.repo, issues: got.issues.slice(0, 30).map(issue => withPrompt('GitHub', { ref: '#' + issue.number, title: issue.title, body: issue.body, author: issue.author, labels: issue.labels, url: issue.url, status: '' })) } };
  }
  if (name === 'linear') {
    const key = secrets.get(secretId('linear'));
    if (!key) return fail('Linear is not connected. Add an API key under Settings.');
    if (connections().linear?.keyOrigin !== originOf(linearUrl())) return fail('The saved Linear key was for another address. Add it again under Settings.');
    try { return { body: { source: 'linear', issues: (await linearIssues(key)).map(issue => withPrompt('Linear', issue)) } }; } catch (error) { return fail(redact(error.message, key)); }
  }
  if (name === 'jira') {
    const jira = connections().jira, token = secrets.get(secretId('jira'));
    if (!jira?.site || !token) return fail('Jira is not connected. Add the site, your email and an API token under Settings.');
    if (jira.keyOrigin !== originOf(jira.site)) return fail('The saved token was for another site. Add it again under Settings.');
    try { return { body: { source: 'jira', issues: (await jiraIssues(jira, token, { checkAddress: !jira.allowLocal })).map(issue => withPrompt('Jira', issue)) } }; } catch (error) { return fail(redact(error.message, token)); }
  }
  return undefined;
}
