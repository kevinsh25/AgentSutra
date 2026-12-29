import { api } from '/store.mjs';
import { keyBytes, sameKey } from '/push-logic.mjs';

// Notifications while the page is closed, on a paired device (core/push.mjs). The browser makes the subscription;
// only its address is sent to the app. Turning on must come from a click, because it asks the browser for permission.
export const pushSupported = () => typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof PushManager === 'function' && typeof Notification === 'function';

const registration = () => navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(() => navigator.serviceWorker.ready);

// 'on', 'off', 'broken' (the push service stopped accepting this device: turn it on again), 'blocked' (the browser refuses) or 'unsupported'.
export async function pushState() {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  try {
    const [{ enabled, broken }, found] = await Promise.all([api('GET', 'push'), navigator.serviceWorker.getRegistration('/')]);
    if (broken) return 'broken';
    return enabled && Notification.permission === 'granted' && await found?.pushManager.getSubscription() ? 'on' : 'off';
  } catch { return 'off'; }
}

export async function enablePush() {
  if (!pushSupported()) throw new Error('This browser cannot receive notifications while the page is closed. On an iPhone or iPad, add this page to the Home Screen first.');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('The browser did not allow notifications. Change this in the browser\'s site settings and try again.');
  const { publicKey } = await api('POST', 'push', {});   // makes the key on the computer if this is the first device
  const ready = await registration();
  let subscription = await ready.pushManager.getSubscription();
  // A subscription made with another key (the computer's key was replaced) is refused by the push service: make a new one.
  if (subscription && !sameKey(subscription.options?.applicationServerKey, publicKey)) { await subscription.unsubscribe().catch(() => {}); subscription = null; }
  try { subscription ||= await ready.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }); }
  catch (error) { throw new Error('The browser could not reach its push service (' + (error.message || error.name) + '). Private windows and some browsers do not support notifications while the page is closed.'); }
  try { await api('PUT', 'push', { endpoint: subscription.endpoint }); }
  catch (error) { await subscription.unsubscribe().catch(() => {}); throw error; }
}

export async function disablePush() {
  await api('DELETE', 'push');
  const found = await navigator.serviceWorker?.getRegistration('/');
  await (await found?.pushManager.getSubscription())?.unsubscribe().catch(() => {});
}
