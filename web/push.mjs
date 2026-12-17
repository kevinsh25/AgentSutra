import { api } from '/store.mjs';

// Notifications while the page is closed, on a paired device (core/push.mjs). The browser makes the subscription;
// only its address is sent to the app. Turning on must come from a click, because it asks the browser for permission.
export const pushSupported = () => typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof PushManager === 'function' && typeof Notification === 'function';

const registration = () => navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(() => navigator.serviceWorker.ready);
const keyBytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

// 'on', 'off', 'blocked' (the browser refuses) or 'unsupported'.
export async function pushState() {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  try {
    const [{ enabled }, found] = await Promise.all([api('GET', 'push'), navigator.serviceWorker.getRegistration('/')]);
    return enabled && Notification.permission === 'granted' && await found?.pushManager.getSubscription() ? 'on' : 'off';
  } catch { return 'off'; }
}

export async function enablePush() {
  if (!pushSupported()) throw new Error('This browser cannot receive notifications while the page is closed. On an iPhone or iPad, add this page to the Home Screen first.');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('The browser did not allow notifications. Change this in the browser\'s site settings and try again.');
  const { publicKey } = await api('GET', 'push');
  const ready = await registration();
  let subscription;
  try { subscription = await ready.pushManager.getSubscription() || await ready.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }); }
  catch (error) { throw new Error('The browser could not reach its push service (' + (error.message || error.name) + '). Private windows and some browsers do not support notifications while the page is closed.'); }
  try { await api('PUT', 'push', { endpoint: subscription.endpoint }); }
  catch (error) { await subscription.unsubscribe().catch(() => {}); throw error; }
}

export async function disablePush() {
  await api('DELETE', 'push');
  const found = await navigator.serviceWorker?.getRegistration('/');
  await (await found?.pushManager.getSubscription())?.unsubscribe().catch(() => {});
}
