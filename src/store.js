/**
 * Base Supabase propre à l'agent (projet « ai-agent ») : jetons, événements, consommation, captures.
 * Jamais la base du back-end Qezaly. Accès par l'API REST avec la clé service_role
 * (AGENT_SUPABASE_URL, AGENT_SUPABASE_KEY). Sans ces variables : tout est ignoré sans erreur.
 */
const URL_ = () => (process.env.AGENT_SUPABASE_URL || '').replace(/\/$/, '');
const KEY = () => process.env.AGENT_SUPABASE_KEY || '';

export const storeEnabled = () => !!(URL_() && KEY());

const headers = (extra = {}) => ({ apikey: KEY(), authorization: `Bearer ${KEY()}`, ...extra });

/** Appel REST sur une table. Renvoie le JSON ou lève une erreur. */
export async function rest(path, { method = 'GET', body, prefer } = {}) {
  const res = await fetch(`${URL_()}/rest/v1/${path}`, {
    method,
    headers: headers({ 'content-type': 'application/json', ...(prefer ? { prefer } : {}) }),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`Supabase ${method} ${path.split('?')[0]} : HTTP ${res.status}`);
  const t = await res.text();
  return t ? JSON.parse(t) : null;
}

/** Ajout sans attendre : une panne de la base ne bloque jamais l'agent. */
export function insert(table, rows) {
  if (!storeEnabled()) return;
  rest(table, { method: 'POST', body: rows, prefer: 'return=minimal' })
    .catch((e) => console.log(`  Base agent : ${e.message}`));
}

/** Envoie un fichier dans le bucket privé « captures ». */
export async function uploadCapture(objectPath, buf, contentType) {
  if (!storeEnabled()) return null;
  const res = await fetch(`${URL_()}/storage/v1/object/captures/${objectPath}`, {
    method: 'POST',
    headers: headers({ 'content-type': contentType, 'x-upsert': 'true' }),
    body: buf,
    signal: AbortSignal.timeout(30000)
  });
  if (!res.ok) throw new Error(`Supabase stockage : HTTP ${res.status}`);
  return objectPath;
}

/** Copie une capture dans le bucket et la note dans agent_captures, sans attendre ni bloquer. */
export function keepCapture(relPath, buf, contentType, pageUrl) {
  if (!storeEnabled()) return;
  uploadCapture(relPath, buf, contentType)
    .then(() => insert('agent_captures', { path: relPath, page_url: pageUrl ?? null, bytes: buf.length }))
    .catch((e) => console.log(`  Base agent : ${e.message}`));
}

const PERSISTED = ['user', 'model', 'action', 'result', 'artifact', 'done', 'system'];

/** Événement de session : journal dans agent_events, consommation dans agent_usage. */
export function recordEvent(e, lastModel) {
  if (!storeEnabled() || !e.sessionId) return;
  if (e.type === 'usage') {
    insert('agent_usage', {
      session_id: e.sessionId, step: e.step ?? null, model: lastModel ?? null,
      tokens_in: e.input ?? null, tokens_out: e.output ?? null, cost_usd: e.usd ?? null, cost_cfa: e.cfa ?? null
    });
    return;
  }
  if (!PERSISTED.includes(e.type)) return;
  const { sessionId, type, step, ts: _t, b64: _b, ...data } = e;
  insert('agent_events', { session_id: sessionId, type, step: step ?? null, data });
}
