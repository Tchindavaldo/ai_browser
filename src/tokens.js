/**
 * Jetons d'accès gérés par API, en plus de RAUVALIA_TOKEN (jeton maître, toujours admin).
 * Stockés hachés (SHA-256) dans tokens.json, à côté des réglages (volume /data sur Fly).
 * La valeur n'est montrée qu'une fois, à la création.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SETTINGS = process.env.RAUVALIA_SETTINGS || path.join(ROOT, 'llm-settings.json');
const FILE = process.env.RAUVALIA_TOKENS || path.join(path.dirname(SETTINGS), 'tokens.json');

const hash = (v) => crypto.createHash('sha256').update(v).digest('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

let list = [];
try { list = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { list = []; }
const save = () => fs.writeFileSync(FILE, JSON.stringify(list, null, 2), { mode: 0o600 });

/** Rôle du jeton : 'admin', 'user' ou null s'il est inconnu. */
export function tokenRole(value) {
  if (!value) return null;
  const master = process.env.RAUVALIA_TOKEN || '';
  if (master && same(value, master)) return 'admin';
  const h = hash(value);
  const t = list.find((x) => same(x.hash, h));
  if (!t) return null;
  t.lastUsed = new Date().toISOString();
  return t.admin ? 'admin' : 'user';
}

/** Liste sans les valeurs. */
export const listTokens = () => list.map(({ hash: _h, ...t }) => t);

/** Crée un jeton ; la valeur n'est renvoyée qu'ici. */
export function createToken({ name, admin = false } = {}) {
  if (!name || typeof name !== 'string') throw new Error('nom requis');
  const value = crypto.randomBytes(24).toString('base64url');
  const t = { id: crypto.randomUUID(), name: name.slice(0, 80), admin: !!admin, created: new Date().toISOString(), lastUsed: null };
  list.push({ ...t, hash: hash(value) });
  save();
  return { ...t, token: value };
}

/** Révoque un jeton. Renvoie false s'il n'existe pas. */
export function revokeToken(id) {
  const n = list.length;
  list = list.filter((t) => t.id !== id);
  if (list.length === n) return false;
  save();
  return true;
}
