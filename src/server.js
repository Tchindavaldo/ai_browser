import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Manager } from './manager.js';
import { CAPTURES } from './browser.js';
import { modelName, llmState, updateSettings, testChain, keyFor } from './llm.js';
import { provider, listModels } from './providers.js';
import { spec } from './openapi.js';
import { tokenRole, tokenOwner, listTokens, createToken, revokeToken } from './tokens.js';
import { handleStats } from './stats.js';
import { netState, updateNet, testNet } from './netconf.js';
import { TaskQueue } from './qezaly/queue.js';
import { handleQezaly, isQezalyPath, qezalyAuthorized } from './qezaly/routes.js';
import { GenericTaskQueue } from './tasks/queue.js';
import { handleTasks } from './tasks/routes.js';

const PORT = Number(process.env.RAUVALIA_PORT || 7331);
// 0.0.0.0 pour exposer sur le réseau local / derrière un tunnel ; 127.0.0.1 par défaut.
const HOST = process.env.RAUVALIA_HOST || '127.0.0.1';
// Si défini, toutes les routes exigent ce jeton (obligatoire dès que le serveur sort de la machine).
const TOKEN = process.env.RAUVALIA_TOKEN || '';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const SWAGGER = path.join(ROOT, 'node_modules', 'swagger-ui-dist');

const clients = new Set();
const broadcast = (event) => {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) res.write(data);
};

const manager = new Manager({
  onEvent: (e) => {
    broadcast(e);
    // Tout changement d'état de session se répercute sur la liste des onglets.
    if (['done', 'state', 'system'].includes(e.type)) broadcast({ type: 'sessions', ...manager.state() });
  }
});

// File des tâches envoyées par le back-end Qezaly (abonnements Netflix, Spotify).
const queue = new TaskQueue(manager);
queue.start().catch((e) => console.log(`  Qezaly : démarrage de la file impossible (${e.message})`));

// API générique de tâches (/api/tasks) : consigne, secrets à part, callback, demande de donnée.
const tasks = new GenericTaskQueue(manager);

/** Message court et actionnable quand un moteur ne démarre pas. */
function launchHint(engine, err) {
  const raw = String(err.message);
  if (/Executable doesn't exist|playwright install/i.test(raw)) {
    return ['edge', 'chrome'].includes(engine)
      ? `${engine} n'est pas installé sur cette machine. Choisis un autre moteur.`
      : `Le navigateur « ${engine} » n'est pas téléchargé. Lance : npx playwright install ${engine}`;
  }
  return `Échec du démarrage de ${engine} : ${raw.split('\n')[0]}`;
}

const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

const readBody = (req, raw = false) =>
  new Promise((resolve, reject) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 1e6) { reject(new Error('trop volumineux')); req.destroy(); } });
    req.on('end', () => { try { resolve(raw ? d : d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.map': 'application/json', '.json': 'application/json'
};

/** Sert un fichier depuis un dossier, sans permettre d'en sortir. */
async function serveFrom(res, dir, rel) {
  const file = path.join(dir, rel);
  if (!file.startsWith(dir)) { json(res, 403, { error: 'interdit' }); return true; }
  try {
    const buf = await fs.readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
    return true;
  } catch { return false; }
}

/**
 * Rôle de la requête ('admin', 'user' ou null) : en-tête Bearer ou cookie posé par le
 * formulaire de connexion. Jamais dans l'URL. Sans RAUVALIA_TOKEN : tout est ouvert.
 */
function roleOf(req) {
  if (!TOKEN) return 'admin';
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const cookie = decodeURIComponent((req.headers.cookie || '').match(/(?:^|;\s*)rauvalia_token=([^;]+)/)?.[1] ?? '');
  return tokenRole(bearer) || tokenRole(cookie);
}

/** Identité du jeton de la requête (pour séparer les tâches de chaque appelant). */
function ownerOf(req) {
  if (!TOKEN) return 'open';
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const cookie = decodeURIComponent((req.headers.cookie || '').match(/(?:^|;\s*)rauvalia_token=([^;]+)/)?.[1] ?? '');
  return tokenOwner(bearer) || tokenOwner(cookie);
}

/** Page de connexion : le jeton part dans le corps d'un POST, jamais dans l'URL. */
const LOGIN_HTML = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Connexion</title>
<meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0">
<form method="post" action="/login" style="display:grid;gap:8px;min-width:260px">
<label for="t">Jeton d'accès</label><input id="t" name="token" type="password" autocomplete="current-password" required>
<button type="submit">Se connecter</button></form></body></html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const id = url.searchParams.get('id');

  try {
    // Le back-end Qezaly a son propre jeton, valable seulement pour ses routes et ses captures.
    const qezalyOk = isQezalyPath(url.pathname) && qezalyAuthorized(req);
    if (url.pathname === '/login' && req.method === 'POST') {
      const tok = new URLSearchParams(await readBody(req, true)).get('token') || '';
      if (TOKEN && tokenRole(tok)) {
        res.setHeader('set-cookie', `rauvalia_token=${encodeURIComponent(tok)}; Path=/; HttpOnly; Secure; SameSite=Strict`);
      }
      res.writeHead(303, { location: '/' });
      return res.end();
    }
    const role = qezalyOk ? null : roleOf(req);
    if (url.pathname !== '/api/health' && !qezalyOk && !role) {
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
        res.writeHead(401, { 'content-type': MIME['.html'] });
        return res.end(LOGIN_HTML);
      }
      return json(res, 401, { error: 'jeton requis (Authorization: Bearer …)' });
    }
    // --- Gestion des jetons (admin seulement) ---
    if (url.pathname === '/api/tokens' || url.pathname.startsWith('/api/tokens/')) {
      if (role !== 'admin') return json(res, 403, { error: 'jeton admin requis' });
      const tid = decodeURIComponent(url.pathname.slice('/api/tokens/'.length));
      if (url.pathname === '/api/tokens' && req.method === 'GET') return json(res, 200, listTokens());
      if (url.pathname === '/api/tokens' && req.method === 'POST') {
        try { return json(res, 201, await createToken(await readBody(req))); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (tid && req.method === 'DELETE') {
        return (await revokeToken(tid)) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'jeton inconnu' });
      }
      return json(res, 405, { error: 'méthode non permise' });
    }
    // --- Statistiques et historique des demandes (admin seulement) ---
    if (url.pathname === '/api/stats' || url.pathname.startsWith('/api/requests')) {
      if (role !== 'admin') return json(res, 403, { error: 'jeton admin requis' });
      if (await handleStats(req, res, url, { json })) return;
    }
    // --- Documentation OpenAPI ---
    if (url.pathname === '/api/openapi.json') return json(res, 200, spec);

    if (url.pathname === '/docs' || url.pathname === '/docs/') {
      res.writeHead(200, { 'content-type': MIME['.html'] });
      return res.end(DOCS_HTML);
    }
    if (url.pathname.startsWith('/docs/')) {
      if (await serveFrom(res, SWAGGER, url.pathname.slice('/docs/'.length))) return;
      return json(res, 404, { error: 'swagger-ui-dist introuvable — lance npm install' });
    }

    // --- Captures livrées par l'agent ---
    if (req.method === 'GET' && url.pathname.startsWith('/captures/')) {
      if (await serveFrom(res, CAPTURES, decodeURIComponent(url.pathname.slice('/captures/'.length)))) return;
      return json(res, 404, { error: 'capture introuvable' });
    }

    if (url.pathname === '/api/captures') {
      let files = [];
      // Sous-dossiers compris (captures rangées par l'agent, ex. netflix/tache-1).
      try { files = await fs.readdir(CAPTURES, { recursive: true }); } catch { /* dossier pas encore créé */ }
      const captures = (await Promise.all(files.filter((f) => /\.(png|jpe?g)$/i.test(f)).map(async (f) => {
        const rel = f.split(path.sep).join('/');
        const st = await fs.stat(path.join(CAPTURES, f));
        const i = rel.lastIndexOf('/');
        return { name: rel.slice(i + 1), folder: i < 0 ? '' : rel.slice(0, i), url: `/captures/${rel}`, bytes: st.size, ts: st.mtimeMs };
      }))).sort((a, b) => b.ts - a.ts);
      return json(res, 200, { captures });
    }

    // --- Interface statique ---
    if (req.method === 'GET' && !url.pathname.startsWith('/api')) {
      if (await serveFrom(res, PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname.slice(1))) return;
      return json(res, 404, { error: 'not found' });
    }

    // --- Flux d'événements (SSE) ---
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': connecté\n\n');
      res.write(`data: ${JSON.stringify({ type: 'sessions', ...manager.state() })}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (url.pathname === '/api/state') return json(res, 200, manager.state());

    // --- API générique de tâches ---
    if (await handleTasks(req, res, url, { queue: tasks, json, readBody, owner: ownerOf(req), admin: role === 'admin' })) return;

    // --- Tâches Qezaly (back-end) ---
    if (await handleQezaly(req, res, url, { queue, json, readBody })) return;

    // --- Vignettes de toutes les sessions (tableau de bord) ---
    if (url.pathname === '/api/thumbs') return json(res, 200, await manager.thumbs());

    // --- Renommer une session ---
    if (url.pathname === '/api/session/rename' && req.method === 'POST') {
      const body = await readBody(req);
      const rec = manager.get(id);
      rec.title = String(body.title ?? '').trim().slice(0, 60) || rec.title;
      broadcast({ type: 'sessions', ...manager.state() });
      return json(res, 200, { ok: true });
    }

    // --- Historique d'une session (au moment de basculer dessus) ---
    if (url.pathname === '/api/history') {
      const rec = manager.get(id);
      return json(res, 200, { id: rec.id, title: rec.title, events: rec.events });
    }

    // --- Nouvelle conversation : nouvel onglet ou nouveau navigateur ---
    if (url.pathname === '/api/session/new' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const { sessionOptions, proxy: _p, ...opts } = body; // options internes (outils, secrets, proxy des tâches) : jamais depuis cette route
        const rec = await manager.createSession(opts);
        broadcast({ type: 'sessions', ...manager.state() });
        return json(res, 200, { id: rec.id, ...manager.state() });
      } catch (e) {
        const msg = launchHint(body.engine ?? 'chromium', e);
        broadcast({ type: 'system', text: msg });
        return json(res, 500, { error: msg });
      }
    }

    // --- Bascule d'onglet ---
    if (url.pathname === '/api/session/select' && req.method === 'POST') {
      manager.get(id);
      manager.activeId = id;
      broadcast({ type: 'sessions', ...manager.state() });
      return json(res, 200, manager.state());
    }

    if (url.pathname === '/api/session/close' && req.method === 'POST') {
      await manager.closeSession(id);
      broadcast({ type: 'sessions', ...manager.state() });
      return json(res, 200, manager.state());
    }

    // --- Couper la tâche en cours ---
    if (url.pathname === '/api/session/cancel' && req.method === 'POST') {
      return json(res, 200, { stopped: manager.cancel(id) });
    }

    // --- Nettoyer la conversation ---
    if (url.pathname === '/api/session/clear' && req.method === 'POST') {
      await manager.clear(id);
      broadcast({ type: 'sessions', ...manager.state() });
      return json(res, 200, { ok: true });
    }

    // --- Modèle choisi pour une session (null = chaîne par défaut) ---
    if (url.pathname === '/api/session/shots' && req.method === 'POST') {
      const body = await readBody(req);
      const rec = manager.sessions.get(body.id ?? manager.activeId);
      if (!rec) return json(res, 404, { error: 'session inconnue' });
      if (body.on !== undefined) rec.session.shotEveryStep = !!body.on;
      if (body.save !== undefined) rec.session.saveEveryStep = !!body.save;
      // « Enregistrer chaque étape » n'a de sens qu'avec « Capture à chaque étape ».
      if (!rec.session.shotEveryStep) rec.session.saveEveryStep = false;
      broadcast({ type: 'sessions', ...manager.state() });
      return json(res, 200, { ok: true, shots: rec.session.shotEveryStep, save: rec.session.saveEveryStep });
    }
    if (url.pathname === '/api/session/model' && req.method === 'POST') {
      const body = await readBody(req);
      const rec = manager.sessions.get(body.id ?? manager.activeId);
      if (!rec) return json(res, 404, { error: 'session inconnue' });
      if (body.provider && body.model) {
        if (!provider(body.provider)) return json(res, 400, { error: 'fournisseur inconnu' });
        rec.session.model = { provider: body.provider, model: String(body.model).trim() };
      } else rec.session.model = null;
      broadcast({ type: 'sessions', ...manager.state() });
      return json(res, 200, { ok: true, model: rec.session.model });
    }

    // --- Nouvel objectif ---
    if (url.pathname === '/api/message' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.objective?.trim()) return json(res, 400, { error: 'objectif vide' });
      let sid = body.id ?? manager.activeId;
      if (!sid || !manager.sessions.has(sid)) sid = (await manager.createSession({ mode: 'browser' })).id;
      try {
        manager.run(sid, body.objective);
      } catch (e) { return json(res, 409, { error: e.message }); }
      broadcast({ type: 'sessions', ...manager.state() });
      return json(res, 202, { id: sid });
    }

    // --- Vue live d'une session ---
    if (url.pathname === '/api/screenshot') {
      const rec = manager.sessions.get(id ?? manager.activeId);
      if (!rec) return json(res, 200, { image: null, url: null });
      try {
        return json(res, 200, {
          image: await rec.tab.screenshot(),
          url: rec.tab.page.url(),
          title: await rec.tab.page.title()
        });
      } catch { return json(res, 200, { image: null, url: null }); }
    }

    // --- Modèles IA ---
    if (url.pathname === '/api/net' && req.method === 'GET') return json(res, 200, netState());
    if (url.pathname === '/api/net' && req.method === 'POST') {
      try { return json(res, 200, updateNet(await readBody(req))); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (url.pathname === '/api/net/test' && req.method === 'POST') return json(res, 200, await testNet());
    if (url.pathname === '/api/llm' && req.method === 'GET') return json(res, 200, llmState());
    if (url.pathname === '/api/llm' && req.method === 'POST') {
      try { return json(res, 200, updateSettings(await readBody(req))); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (url.pathname === '/api/llm/models') {
      const p = provider(url.searchParams.get('provider'));
      if (!p) return json(res, 404, { error: 'fournisseur inconnu' });
      try { return json(res, 200, await listModels(p, keyFor(p.id))); }
      catch (e) { return json(res, 502, { error: `Liste indisponible : ${e.message}` }); }
    }
    if (url.pathname === '/api/llm/test' && req.method === 'POST') return json(res, 200, await testChain());

    if (url.pathname === '/api/health') {
      const t = manager.state().totals;
      return json(res, 200, {
        ok: true, uptime: process.uptime(), model: modelName(),
        sessions: t.sessions, browsers: t.browsers, running: t.running, auth: !!TOKEN
      });
    }

    // --- Couper le serveur ---
    if (url.pathname === '/api/shutdown' && req.method === 'POST') {
      json(res, 200, { ok: true });
      broadcast({ type: 'system', text: 'Serveur en cours d’arrêt…' });
      setTimeout(async () => { await manager.closeAll(); server.close(); process.exit(0); }, 200);
      return;
    }

    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, e.message === 'session inconnue' ? 404 : 500, { error: String(e.message) });
  }
});

/** Swagger UI servi depuis node_modules — aucune ressource externe. */
const DOCS_HTML = `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<title>Rauvalia — API</title><link rel="stylesheet" href="/docs/swagger-ui.css">
<style>body{margin:0;background:#0a0d13}.topbar{display:none}
.swagger-ui{filter:invert(.92) hue-rotate(180deg)}</style></head><body>
<div id="ui"></div><script src="/docs/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:'/api/openapi.json',dom_id:'#ui',docExpansion:'list',defaultModelsExpandDepth:1,tryItOutEnabled:true});</script>
</body></html>`;

server.listen(PORT, HOST, () => {
  const base = `http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`;
  // Le jeton s'applique aussi en local : cloudflared se connecte via 127.0.0.1,
  // exempter la boucle locale reviendrait à ouvrir le tunnel à tout le monde.
  // Jeton masqué : les logs (Fly ou autres) ne doivent pas suffire pour entrer. Valeur complète dans .env.
  console.log(`\n  Rauvalia   → ${base}/`);
  console.log(`  API docs   → ${base}/docs`);
  console.log(`  Écoute sur ${HOST}:${PORT}${TOKEN ? '  · jeton requis' : '  · sans authentification'}`);
  if (HOST === '0.0.0.0' && !TOKEN) {
    console.log('  ATTENTION : Serveur exposé SANS jeton. Définis RAUVALIA_TOKEN avant de l’ouvrir vers l’extérieur.');
  }
  console.log('');
});

process.on('SIGINT', async () => { await manager.closeAll(); process.exit(0); });
