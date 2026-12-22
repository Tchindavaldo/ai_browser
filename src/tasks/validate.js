/**
 * Contrôle du corps de POST /api/tasks (API générique de tâches).
 * Renvoie { spec, secrets } ou lève une erreur lisible. Les secrets sortent à part :
 * ils ne vont jamais dans la description de la tâche (vue, callback, journal).
 */
import { provider } from '../providers.js';

const NAME_RE = /^[\w.]{1,40}$/;
const MAX_SECRETS = 30;
export const LIMITS = { maxSteps: 150, defaultSteps: 40, inputWait: 1800, defaultInputWait: 300 };

/** Adresse de callback : https obligatoire, http accepté seulement vers la machine locale. */
export function checkCallbackUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new Error('callback.url invalide'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new Error('callback.url doit être en https (http seulement vers localhost)');
  }
  if (u.username || u.password) throw new Error('callback.url ne doit pas contenir d’identifiants : utiliser callback.token');
  return u.toString();
}

function int(v, name, min, max, dflt) {
  if (v === undefined || v === null) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} doit être un entier entre ${min} et ${max}`);
  return n;
}

/** Valide la demande. */
export function parseTask(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('corps JSON attendu');
  const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
  if (!instruction) throw new Error('instruction requise');
  if (instruction.length > 20000) throw new Error('instruction trop longue (20 000 caractères au plus)');

  const secrets = {};
  if (body.secrets !== undefined && body.secrets !== null) {
    if (typeof body.secrets !== 'object' || Array.isArray(body.secrets)) throw new Error('secrets doit être un objet { nom: valeur }');
    const entries = Object.entries(body.secrets);
    if (entries.length > MAX_SECRETS) throw new Error(`${MAX_SECRETS} secrets au plus`);
    for (const [k, v] of entries) {
      if (!NAME_RE.test(k)) throw new Error(`nom de secret invalide : ${k.slice(0, 40)} (lettres, chiffres, _ et .)`);
      if (!['string', 'number'].includes(typeof v) || String(v) === '') throw new Error(`secret ${k} : valeur texte ou nombre attendue`);
      secrets[k] = String(v);
    }
  }

  let callback = null;
  if (body.callback !== undefined && body.callback !== null) {
    const c = typeof body.callback === 'string' ? { url: body.callback } : body.callback;
    if (typeof c !== 'object' || !c.url) throw new Error('callback.url requis');
    callback = { url: checkCallbackUrl(c.url) };
    if (c.token !== undefined) {
      if (typeof c.token !== 'string' || !c.token) throw new Error('callback.token : texte attendu');
      callback.token = c.token;
    }
    if (c.secret !== undefined) {
      if (typeof c.secret !== 'string' || c.secret.length < 16) throw new Error('callback.secret : 16 caractères au moins');
      callback.secret = c.secret;
    }
  }

  let model = null;
  if (body.model !== undefined && body.model !== null) {
    const m = body.model;
    if (typeof m !== 'object' || !m.provider || !m.model) throw new Error('model : { provider, model } attendu');
    if (!provider(m.provider)) throw new Error(`fournisseur inconnu : ${String(m.provider).slice(0, 40)}`);
    model = { provider: String(m.provider), model: String(m.model).trim() };
  }

  if (body.proxy !== undefined && body.proxy !== null && typeof body.proxy !== 'boolean') throw new Error('proxy : true ou false');
  if (body.steps !== undefined && typeof body.steps !== 'boolean') throw new Error('steps : true ou false');
  const reference = body.reference === undefined || body.reference === null ? null : String(body.reference).slice(0, 200);

  return {
    spec: {
      instruction,
      reference,
      returnSteps: !!body.steps,
      model,
      proxy: typeof body.proxy === 'boolean' ? body.proxy : null,
      maxSteps: int(body.maxSteps, 'maxSteps', 1, LIMITS.maxSteps, LIMITS.defaultSteps),
      inputWait: int(body.inputWait, 'inputWait', 10, LIMITS.inputWait, LIMITS.defaultInputWait),
      callback
    },
    secrets
  };
}

/** Remplace toute valeur secrète écrite en clair par son repère {{nom}}. */
export function maskSecrets(text, secrets) {
  let s = String(text ?? '');
  for (const [n, v] of Object.entries(secrets || {})) if (v && v.length >= 3) s = s.split(v).join(`{{${n}}}`);
  return s;
}
