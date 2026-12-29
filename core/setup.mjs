import { createRunner, parseProgram } from './checks.mjs';

// A project's setup command prepares a new worktree before the agent's first turn: installing packages,
// making a virtual environment, building. It has the shape of a check and is validated and run by the same
// code. Like the check, only the person can set it, through the API. Nothing in a repository, a session
// request or an agent's output is read for it.
export const parseSetup = value => parseProgram(value, 'setup command');

// The result is kept in the session's meta as `setup`, and the output in `setup.log` in its data folder.
export const createSetups = ({ store, touch, sandbox }) => createRunner({ store, touch, sandbox, key: 'setup', noun: 'setup' });

// A setup that is still running, or that did not finish cleanly and has not been answered, holds the
// session's messages: the person decides whether the agent starts without it.
export const setupUnsettled = meta => !!meta.setup && meta.setup.status !== 'passed' && !meta.setup.continued;
