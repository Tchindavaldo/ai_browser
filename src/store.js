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

/** Copie une capture dans le bucket et la note dans agent_captures (demande, étape), sans bloquer. */
export function keepCapture(relPath, buf, contentType, meta = {}) {
  if (!storeEnabled()) return;
  uploadCapture(relPath, buf, contentType)
    .then(() => insert('agent_captures', {
      path: relPath, bytes: buf.length, page_url: meta.pageUrl ?? null, session_id: meta.sessionId ?? null,
      request_id: meta.requestId ?? null, step: meta.step ?? null, kind: meta.kind ?? null
    }))
    .catch((e) => console.log(`  Base agent : ${e.message}`));
}

/** Début d'une demande (un objectif donné à l'agent). */
export function startRequest(r) {
  insert('agent_requests', {
    id: r.id, session_id: r.sessionId, objective: String(r.objective ?? '').slice(0, 4000),
    source: r.source ?? 'interface', task_ref: r.taskRef ?? null, service: r.service ?? null
  });
}

/** Fin d'une demande : statut, résultat et totaux. */
export function endRequest(id, res = {}) {
  if (!storeEnabled() || !id) return;
  const u = res.usage ?? {};
  rest(`agent_requests?id=eq.${id}`, {
    method: 'PATCH', prefer: 'return=minimal',
    body: {
      status: res.cancelled ? 'cancelled' : res.success ? 'done' : 'failed', success: !!res.success,
      result: String(res.result ?? '').slice(0, 4000), steps: res.steps ?? null,
      tokens_in: u.input ?? null, tokens_out: u.output ?? null,
      cost_usd: u.unknown ? null : u.usd ?? null, cost_cfa: u.unknown ? null : u.cfa ?? null,
      ended_at: new Date().toISOString()
    }
  }).catch((e) => console.log(`  Base agent : ${e.message}`));
}

/** Lien temporaire (1 h) vers une capture du bucket privé. */
export async function signedUrl(objectPath) {
  const res = await fetch(`${URL_()}/storage/v1/object/sign/captures/${objectPath}`, {
    method: 'POST', headers: headers({ 'content-type': 'application/json' }),
    body: JSON.stringify({ expiresIn: 3600 }), signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) return null;
  const { signedURL } = await res.json();
  return signedURL ? `${URL_()}/storage/v1${signedURL}` : null;
}

const PERSISTED = ['user', 'model', 'action', 'result', 'artifact', 'done', 'system'];

/** Événement de session : journal dans agent_events, consommation dans agent_usage. */
export function recordEvent(e, ctx = {}) {
  if (!storeEnabled() || !e.sessionId) return;
  const request_id = ctx.requestId ?? null;
  if (e.type === 'usage') {
    insert('agent_usage', {
      session_id: e.sessionId, request_id, step: e.step ?? null, model: ctx.model ?? null,
      tokens_in: e.input ?? null, tokens_out: e.output ?? null, cost_usd: e.usd ?? null, cost_cfa: e.cfa ?? null
    });
    return;
  }
  if (!PERSISTED.includes(e.type)) return;
  const { sessionId, type, step, ts: _t, b64: _b, ...data } = e;
  insert('agent_events', { session_id: sessionId, request_id, type, step: step ?? null, data });
}
