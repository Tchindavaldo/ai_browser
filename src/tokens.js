/**
 * Jetons d'accès gérés par API, en plus de RAUVALIA_TOKEN (jeton maître, toujours admin).
 * Stockés hachés (SHA-256) : dans la base de l'agent (table agent_tokens) si elle est
 * configurée, sinon dans tokens.json à côté des réglages. Valeur montrée une seule fois.
 * La vérification reste synchrone : liste gardée en mémoire, rechargée chaque minute.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { storeEnabled, rest } from './store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SETTINGS = process.env.RAUVALIA_SETTINGS || path.join(ROOT, 'llm-settings.json');
const FILE = process.env.RAUVALIA_TOKENS || path.join(path.dirname(SETTINGS), 'tokens.json');

const hash = (v) => crypto.createHash('sha256').update(v).digest('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const fromRow = (r) => ({ id: r.id, name: r.name, admin: r.admin, created: r.created_at, lastUsed: r.last_used, hash: r.hash });

let list = [];
const saveFile = () => fs.writeFileSync(FILE, JSON.stringify(list, null, 2), { mode: 0o600 });

async function reload() {
  if (!storeEnabled()) return;
  try {
    const rows = await rest('agent_tokens?revoked_at=is.null&select=*&order=created_at');
    list = rows.map(fromRow);
  } catch (e) { console.log(`  Jetons : rechargement impossible (${e.message})`); }
}

if (storeEnabled()) { reload(); setInterval(reload, 60_000).unref(); }
else { try { list = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { list = []; } }

/** Rôle du jeton : 'admin', 'user' ou null s'il est inconnu. */
export function tokenRole(value) {
  if (!value) return null;
  const master = process.env.RAUVALIA_TOKEN || '';
  if (master && same(value, master)) return 'admin';
  const h = hash(value);
  const t = list.find((x) => same(x.hash, h));
  if (!t) return null;
  t.lastUsed = new Date().toISOString();
  if (storeEnabled()) rest(`agent_tokens?id=eq.${t.id}`, { method: 'PATCH', body: { last_used: t.lastUsed }, prefer: 'return=minimal' }).catch(() => {});
  return t.admin ? 'admin' : 'user';
}

/** Identité stable du jeton (sans effet de bord) : 'master', l'id du jeton, ou null. */
export function tokenOwner(value) {
  if (!value) return null;
  const master = process.env.RAUVALIA_TOKEN || '';
  if (master && same(value, master)) return 'master';
  const h = hash(value);
  return list.find((x) => same(x.hash, h))?.id ?? null;
}

/** Liste sans les valeurs. */
export const listTokens = () => list.map(({ hash: _h, ...t }) => t);

/** Crée un jeton ; la valeur n'est renvoyée qu'ici. */
export async function createToken({ name, admin = false } = {}) {
  if (!name || typeof name !== 'string') throw new Error('nom requis');
  const value = crypto.randomBytes(24).toString('base64url');
  let t = { id: crypto.randomUUID(), name: name.slice(0, 80), admin: !!admin, created: new Date().toISOString(), lastUsed: null, hash: hash(value) };
  if (storeEnabled()) {
    const [row] = await rest('agent_tokens', { method: 'POST', body: { id: t.id, name: t.name, admin: t.admin, hash: t.hash }, prefer: 'return=representation' });
    t = fromRow(row);
    list.push(t);
  } else { list.push(t); saveFile(); }
  const { hash: _h, ...pub } = t;
  return { ...pub, token: value };
}

/** Révoque un jeton. Renvoie false s'il n'existe pas. */
export async function revokeToken(id) {
  if (!list.some((t) => t.id === id)) return false;
  if (storeEnabled()) {
    await rest(`agent_tokens?id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', body: { revoked_at: new Date().toISOString() }, prefer: 'return=minimal' });
  }
  list = list.filter((t) => t.id !== id);
  if (!storeEnabled()) saveFile();
  return true;
}
