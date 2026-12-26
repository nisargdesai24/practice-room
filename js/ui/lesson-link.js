import { parsePack } from '../import/pack.js';
import { savePack } from '../store.js';

// Only same-origin, sealed teacher packs. The key stays in the URL fragment.
export async function openLesson(route, alive) {
  const match = /^link\.([a-f0-9]{20})\.([A-Za-z0-9_-]{43})$/.exec(route.id);
  if (!match) throw Error('This lesson link is incomplete. Open the original link again.');
  const [, id, secret] = match;
  const url = new URL('../../content/links/' + id + '.bin', import.meta.url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  let bytes;
  try {
    const response = await fetch(url, {signal: controller.signal});
    if (!response.ok) throw Error();
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    throw Error('Could not load the lesson. Check your connection and reopen the link.');
  } finally { clearTimeout(timer); }
  if (!alive()) return;
  let text;
  try {
    const raw = Uint8Array.from(atob(secret.replace(/-/g, '+').replace(/_/g, '/') + '='), c => c.charCodeAt(0));
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    const decoded = await crypto.subtle.decrypt({name:'AES-GCM', iv:bytes.slice(0,12)}, key, bytes.slice(12));
    text = new TextDecoder().decode(decoded);
  } catch {
    throw Error('This lesson could not be unlocked. Open the full link in Safari or Chrome.');
  }
  const { pack, songs, warnings } = parsePack(text);
  const index = Number(route.query.get('i') || 0);
  if (warnings.length || !Number.isInteger(index) || !songs[index]) throw Error('Invalid lesson. Ask for a fresh link.');
  if (!alive()) return;
  return (await savePack(pack.id, songs)).songs[index].id;
}

// Individual student exercises travel only in the fragment. Check the teacher's
// digest list before decompressing or touching local imports.
export async function openExercise(route, alive) {
  const token = route.id.slice('lesson.'.length);
  if (!/^[A-Za-z0-9_-]{1,16000}$/.test(token)) throw Error('Incomplete exercise link.');
  const bytes = Uint8Array.from(atob(token.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0));
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
    b => b.toString(16).padStart(2,'0')).join('');
  const response = await fetch(new URL('../../content/approved-links.json', import.meta.url));
  if (!response.ok || !(await response.json()).includes(digest)) throw Error('Check the full exercise link with your teacher.');
  if (typeof DecompressionStream === 'undefined') throw Error('Open the link in a recent Safari or Chrome browser.');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const data = await new Response(stream).json();
  data.id = 'ex-' + digest.slice(0,20);
  const {pack,songs} = parsePack(JSON.stringify(data));
  if (!alive()) return;
  return (await savePack(pack.id,songs)).songs[0].id;
}
