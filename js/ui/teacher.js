// Signed links carry the selected lessons in the fragment. Verify before decoding.
import {parsePack} from '../import/pack.js';
import {savePack} from '../store.js';

const teacher = {"kty":"EC","x":"S74dptxCKRScVhjvtL7q6AbhB9IiUl9v2OBAAozTaxg","y":"hTRlvYxSUxWbrJQclqRsKWV0fbBh8M9svtjfmgmjHlA","crv":"P-256"};
function decode(value) {
  return Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')), c=>c.charCodeAt(0));
}
export async function openTeacherLink(route, alive) {
  const token = route.query.get('lesson') || '';
  const invalid = () => new Error('This lesson link is incomplete or changed. Open the full link from your teacher.');
  if (!/^[\w-]{1,24000}\.[\w-]{86}$/.test(token)) throw invalid();
  const [body,sig] = token.split('.');
  const bytes = decode(body);
  const key = await crypto.subtle.importKey('jwk',teacher,{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
  if (!await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},key,decode(sig),bytes)) throw invalid();
  if (!alive()) return;
  if (typeof DecompressionStream === 'undefined') throw Error('Open the link in a recent Safari or Chrome browser.');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const data = await new Response(stream).json();
  const {pack,songs,warnings} = parsePack(JSON.stringify(data));
  if (!pack.id.startsWith('class-') || warnings.length || !songs[data.start]) throw invalid();
  if (!alive()) return;
  const saved = await savePack(pack.id,songs);
  return saved.songs[data.start].id;
}
