// The Check button of the sandbox settings: asks the engine for its version and whether an image is present. It changes
// nothing and pulls nothing. Closed to paired devices (core/remote.mjs lists the routes a device may use).
import { HttpError, record } from '../util.mjs';
import { parseSandbox } from '../sandbox.mjs';

export async function sandboxRoutes({ route, id, body, hub, store }) {
  if (route !== 'POST projects/:id/sandbox') return undefined;
  const project = store.state.projects.find(entry => entry.id === id);
  if (!project) throw new HttpError(404, 'That project no longer exists.');
  if (!record(body) || Object.keys(body).some(key => key !== 'sandbox')) throw new HttpError(400, 'Send {"sandbox": {...}} with the settings to check, or an empty object to check the saved ones.');
  const config = body.sandbox === undefined ? project.sandbox : parseSandbox(body.sandbox);
  if (!config) throw new HttpError(409, 'This project has no sandbox settings to check.');
  return { body: await hub.sandbox.inspect(config) };
}
