/**
 * Synced HD Watch-Party Movie Bot + Discord Activity + Upload Dashboard
 *
 * Works BOTH:
 *   1. Directly inside Discord Activities (Android, iOS, Web, Desktop) via URL Mappings:
 *        /pd  -> pixeldrain.com
 *        /    -> watchparty-movie-bot-1.onrender.com
 *   2. In any external browser (/watch for synced playback, / or /admin for upload dashboard)
 *
 * Discord Slash Commands:
 *   /playlocalvc - Pick a movie from your dashboard & post a Watch Room link
 *   /upload      - Get your private Movie Upload Dashboard link
 *   /pause       - Pause the movie for everyone
 *   /resume      - Resume the movie for everyone
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { WebSocketServer } from 'ws';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  ComponentType,
  EmbedBuilder,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
} from 'discord.js';

const {
  TOKEN,
  CLIENT_ID,
  UPLOAD_PASSWORD = 'WatchParty2026',
  PUBLIC_URL = '',
  PORT = 3000,
} = process.env;

if (!TOKEN || !CLIENT_ID) {
  console.error('Missing required env vars: TOKEN and CLIENT_ID');
  process.exit(1);
}

const DATA_DIR = path.resolve(process.env.DATA_DIR || './uploads');
const LINKS_FILE = path.join(DATA_DIR, 'links.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

const ALLOWED_EXTS = new Set(['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.ogg', '.mp3']);

function sanitizeName(raw) {
  const base = path.basename(raw || '').replace(/[^A-Za-z0-9._ -]/g, '_').replace(/\s+/g, '_');
  return base && base !== '.' && base !== '..' ? base : `movie_${Date.now()}.mp4`;
}

function loadSavedLinks() {
  try {
    if (fs.existsSync(LINKS_FILE)) return JSON.parse(fs.readFileSync(LINKS_FILE, 'utf8'));
  } catch (_) {}
  return [];
}

function saveLinks(links) {
  fs.writeFileSync(LINKS_FILE, JSON.stringify(links, null, 2));
}

function listAllMovies() {
  const localFiles = fs
    .readdirSync(DATA_DIR)
    .filter((n) => ALLOWED_EXTS.has(path.extname(n).toLowerCase()))
    .map((name) => {
      const st = fs.statSync(path.join(DATA_DIR, name));
      return {
        id: `file:${name}`,
        title: name,
        type: 'file',
        sizeMb: +(st.size / (1024 * 1024)).toFixed(2),
        src: `/stream/${encodeURIComponent(name)}`,
        mtime: st.mtimeMs,
      };
    });

  const links = loadSavedLinks().map((l) => ({
    id: `link:${l.id}`,
    title: l.title,
    type: 'link',
    sizeMb: null,
    src: l.url,
    mtime: l.addedAt || 0,
  }));

  return [...localFiles, ...links].sort((a, b) => b.mtime - a.mtime);
}

// -------------------- Shared Watch-Party Sync State --------------------
const roomState = {
  movieId: null,
  title: '',
  src: '',
  paused: true,
  currentTime: 0,
  updatedAt: Date.now(),
};

function getEffectiveTime() {
  if (roomState.paused) return roomState.currentTime;
  return roomState.currentTime + (Date.now() - roomState.updatedAt) / 1000;
}

const app = express();
app.use(express.json());
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcastState() {
  const payload = JSON.stringify({
    type: 'sync',
    movieId: roomState.movieId,
    title: roomState.title,
    src: roomState.src,
    paused: roomState.paused,
    currentTime: getEffectiveTime(),
    viewers: wss.clients.size,
  });
  for (const ws of wss.clients) {
    if (ws.readyState === 1) ws.send(payload);
  }
}

wss.on('connection', (ws) => {
  broadcastState();
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'control') {
        if (typeof msg.paused === 'boolean') roomState.paused = msg.paused;
        if (typeof msg.currentTime === 'number' && Number.isFinite(msg.currentTime)) {
          roomState.currentTime = Math.max(0, msg.currentTime);
        }
        roomState.updatedAt = Date.now();
        broadcastState();
      } else if (msg.type === 'selectMovie' && msg.id) {
        const movie = listAllMovies().find((m) => m.id === msg.id);
        if (movie) {
          roomState.movieId = movie.id;
          roomState.title = movie.title;
          roomState.src = movie.src;
          roomState.paused = false;
          roomState.currentTime = 0;
          roomState.updatedAt = Date.now();
          broadcastState();
        }
      }
    } catch (_) {}
  });
  ws.on('close', () => broadcastState());
});

// -------------------- Auth & File Upload --------------------
function checkPassword(req, res, next) {
  if (!UPLOAD_PASSWORD) return next();
  const token = (req.headers['x-upload-password'] || req.query.pass || '').toString().trim();
  if (token !== UPLOAD_PASSWORD) return res.status(401).send('Unauthorized');
  next();
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, DATA_DIR),
    filename: (_req, file, cb) => cb(null, sanitizeName(file.originalname)),
  }),
  fileFilter: (_req, file, cb) => cb(null, ALLOWED_EXTS.has(path.extname(file.originalname || '').toLowerCase())),
});

app.get('/health', (_req, res) => res.send('OK'));

// Public movie list (titles + IDs only) for the Activity dropdown
app.get('/api/public-movies', (_req, res) => {
  res.json({
    movies: listAllMovies().map((m) => ({ id: m.id, title: m.title, sizeMb: m.sizeMb })),
  });
});

// Range-supported HD video streaming
app.get('/stream/:name', (req, res) => {
  const filePath = path.join(DATA_DIR, sanitizeName(req.params.name));
  if (!fs.existsSync(filePath)) return res.status(404).send('Movie not found');
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg' };
  const contentType = mimeMap[ext] || 'video/mp4';

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? Math.min(parseInt(parts[1], 10), fileSize - 1) : fileSize - 1;
    if (start >= fileSize) return res.status(416).send('Range Not Satisfiable');
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': contentType,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { 'Content-Length': fileSize, 'Content-Type': contentType, 'Accept-Ranges': 'bytes' });
    fs.createReadStream(filePath).pipe(res);
  }
});

function renderWatchPage() {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Watch Party Room</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:#090b10;color:#f3f4f6;font-family:system-ui,sans-serif;display:flex;flex-direction:column;min-height:100vh}
  header{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 14px;background:#12151f;border-bottom:1px solid #23283a;flex-wrap:wrap}
  #title{font-weight:700;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:120px}
  select{background:#1c2130;color:#fff;border:1px solid #374151;border-radius:8px;padding:6px 8px;font-size:12px;max-width:180px}
  #viewers{font-size:12px;background:#5865f2;padding:4px 10px;border-radius:999px;flex-shrink:0}
  main{flex:1;display:flex;align-items:center;justify-content:center;background:#000;position:relative}
  video{width:100%;max-height:78vh;background:#000}
  .bar{display:flex;gap:8px;justify-content:center;padding:10px;background:#12151f;flex-wrap:wrap}
  button{padding:8px 12px;border:0;border-radius:8px;background:#262c3f;color:#fff;font-weight:600;font-size:13px;cursor:pointer}
  button.primary{background:#5865f2}
</style></head><body>
<header>
  <div id="title">Waiting for movie...</div>
  <select id="moviePicker" onchange="pickMovie(this.value)"><option value="">Pick a movie...</option></select>
  <div id="viewers">1 watching</div>
</header>
<main><video id="v" controls playsinline></video></main>
<div class="bar">
  <button class="primary" onclick="sendCtrl(false, v.currentTime)">Play for All</button>
  <button onclick="sendCtrl(true, v.currentTime)">Pause for All</button>
  <button onclick="sendCtrl(v.paused, Math.max(0, v.currentTime - 10))">-10s</button>
  <button onclick="sendCtrl(v.paused, v.currentTime + 10)">+10s</button>
  <button onclick="sendCtrl(v.paused, v.currentTime)">Sync</button>
</div>
<script>
  const params = new URLSearchParams(location.search);
  const frameId = params.get('frame_id');
  const isDiscord = Boolean(frameId) || location.hostname.endsWith('discordsays.com');
  const prefix = isDiscord ? '/.proxy' : '';

  // Complete Discord Embedded App SDK RPC handshake with zero external CDN scripts
  if (isDiscord && window.parent && window.parent !== window) {
    try {
      window.parent.postMessage([0, { v: 1, encoding: 'json', client_id: ${JSON.stringify(CLIENT_ID)}, frame_id: frameId || '' }], '*');
    } catch (_) {}
  }

  const v = document.getElementById('v');
  const titleEl = document.getElementById('title');
  const viewersEl = document.getElementById('viewers');
  const picker = document.getElementById('moviePicker');
  let ws, currentSrc = '', ignoreEvents = false;

  function resolveMediaUrl(rawSrc) {
    if (!rawSrc) return '';
    if (!isDiscord) return rawSrc;
    if (rawSrc.startsWith('/')) return prefix + rawSrc;
    try {
      const u = new URL(rawSrc);
      if (u.hostname === 'pixeldrain.com' || u.hostname.endsWith('.pixeldrain.com')) {
        return prefix + '/pd' + u.pathname + u.search;
      }
    } catch (_) {}
    return rawSrc;
  }

  function sendCtrl(paused, currentTime) {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'control', paused, currentTime }));
    }
  }

  function pickMovie(id) {
    if (id && ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'selectMovie', id }));
    }
  }

  async function loadPicker() {
    try {
      const res = await fetch(prefix + '/api/public-movies');
      const data = await res.json();
      picker.innerHTML = '<option value="">Switch movie...</option>';
      for (const m of data.movies || []) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = m.title;
        picker.appendChild(opt);
      }
    } catch (_) {}
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(proto + '//' + location.host + prefix + '/ws');
    ws.onmessage = (e) => {
      const s = JSON.parse(e.data);
      if (s.type !== 'sync') return;
      viewersEl.textContent = (s.viewers || 1) + ' watching';
      titleEl.textContent = s.title || 'Pick a movie above or run /playlocalvc';
      const resolved = resolveMediaUrl(s.src);
      if (resolved && resolved !== currentSrc) {
        currentSrc = resolved;
        v.src = resolved;
        v.load();
      }
      if (!resolved) return;
      ignoreEvents = true;
      if (Math.abs((v.currentTime || 0) - s.currentTime) > 1.8) {
        v.currentTime = s.currentTime;
      }
      if (s.paused) v.pause();
      else v.play().catch(() => {});
      setTimeout(() => { ignoreEvents = false; }, 350);
    };
    ws.onclose = () => setTimeout(connect, 2500);
  }

  v.addEventListener('play', () => { if (!ignoreEvents) sendCtrl(false, v.currentTime); });
  v.addEventListener('pause', () => { if (!ignoreEvents) sendCtrl(true, v.currentTime); });
  v.addEventListener('seeked', () => { if (!ignoreEvents) sendCtrl(v.paused, v.currentTime); });

  // Keep Render awake ONLY while someone has the movie player open
  setInterval(() => { fetch(prefix + '/health').catch(() => {}); }, 240000);

  loadPicker();
  connect();
</script></body></html>`;
}

function renderDashboardPage(req, res) {
  const pass = (req.query.pass || '').toString();
  if (UPLOAD_PASSWORD && pass !== UPLOAD_PASSWORD) {
    return res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Movie Dashboard Login</title>
<style>body{margin:0;padding:24px;background:#0f1117;color:#fff;font-family:system-ui,sans-serif}.card{max-width:400px;margin:40px auto;background:#181b24;padding:22px;border-radius:12px}
input,button{width:100%;padding:12px;border-radius:8px;margin-top:10px;box-sizing:border-box}input{border:1px solid #374151;background:#10131a;color:#fff}button{border:0;background:#5865f2;color:#fff;font-weight:600}</style>
</head><body><div class="card"><h2>Movie Dashboard</h2><form method="GET"><input type="password" name="pass" placeholder="Upload Password" required/><button>Open Dashboard</button></form></div></body></html>`);
  }

  res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Movie Watch-Party Dashboard</title>
<style>
  *{box-sizing:border-box} body{margin:0;padding:18px;background:#0f1117;color:#f3f4f6;font-family:system-ui,sans-serif}
  .card{max-width:540px;margin:0 auto;background:#181b24;padding:20px;border-radius:14px;border:1px solid #2b3040}
  h1{font-size:20px;margin:0 0 6px} p.sub{color:#9ca3af;font-size:13px;margin:0 0 14px}
  input[type=file],input[type=text],input[type=url]{width:100%;padding:11px;background:#10131a;border:1px solid #374151;border-radius:8px;color:#fff;margin-bottom:10px}
  button{width:100%;padding:11px;border:0;border-radius:8px;background:#5865f2;color:#fff;font-weight:600;cursor:pointer}
  progress{width:100%;height:10px;margin-top:10px;display:none} #st{margin:10px 0;font-size:13px;color:#a5b4fc;min-height:18px}
  .row{display:flex;justify-content:space-between;align-items:center;gap:8px;background:#10131a;padding:10px;border-radius:8px;margin-top:8px}
  .meta{font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .acts{display:flex;gap:6px;flex-shrink:0}.sm{width:auto;padding:6px 10px;font-size:12px}.del{background:#dc2626}
</style></head><body><div class="card">
  <h1>Movie Watch-Party Dashboard</h1>
  <p class="sub">Save Pixeldrain direct links (<code>/api/file/ID</code>) or upload clips, then watch inside Discord Activities or <b>/playlocalvc</b>.</p>
  <input id="lt" type="text" placeholder="Movie Title"/>
  <input id="lu" type="url" placeholder="Direct MP4 / Pixeldrain (/api/file/...) URL"/>
  <button onclick="addLink()">Save Direct Movie Link</button>
  <hr style="border:0;border-top:1px solid #2b3040;margin:16px 0"/>
  <input id="f" type="file" accept="video/*,audio/*,.mkv"/>
  <button id="ub" onclick="upFile()">Upload Small File (&lt;100 MB)</button>
  <progress id="p" max="100" value="0"></progress>
  <div id="st"></div>
  <h3 style="margin-top:18px">Your Movies</h3>
  <div id="list">Loading...</div>
</div>
<script>
  const PASS = ${JSON.stringify(pass)};
  const H = PASS ? { 'x-upload-password': PASS } : {};
  const st = (m) => { document.getElementById('st').textContent = m; };
  async function load() {
    const d = await (await fetch('/api/movies', { headers: H })).json();
    const el = document.getElementById('list');
    if (!d.movies?.length) { el.innerHTML = '<p class="sub">No movies yet.</p>'; return; }
    el.innerHTML = '';
    for (const m of d.movies) {
      const row = document.createElement('div'); row.className = 'row';
      row.innerHTML = '<div class="meta">' + m.title + (m.sizeMb ? ' (' + m.sizeMb + ' MB)' : ' (Link)') + '</div>'
        + '<div class="acts"><button class="sm" onclick="startMovie(' + JSON.stringify(m.id) + ')">Watch</button>'
        + '<button class="sm del" onclick="delMovie(' + JSON.stringify(m.id) + ')">Del</button></div>';
      el.appendChild(row);
    }
  }
  function upFile() {
    const file = document.getElementById('f').files[0]; if (!file) return;
    const p = document.getElementById('p'), b = document.getElementById('ub');
    b.disabled = true; p.style.display = 'block'; p.value = 0; st('Uploading...');
    const fd = new FormData(); fd.append('file', file);
    const x = new XMLHttpRequest(); x.open('POST', '/api/upload');
    if (PASS) x.setRequestHeader('x-upload-password', PASS);
    x.upload.onprogress = (e) => { if (e.lengthComputable) { const pct = Math.round(e.loaded / e.total * 100); p.value = pct; st('Uploading ' + pct + '%'); } };
    x.onload = () => { b.disabled = false; st(x.status < 300 ? 'Uploaded! Use /playlocalvc or Discord Activity.' : 'Error: ' + x.responseText); load(); };
    x.send(fd);
  }
  async function addLink() {
    const title = document.getElementById('lt').value.trim(), url = document.getElementById('lu').value.trim();
    if (!title || !url) return st('Enter both title and URL.');
    const r = await fetch('/api/links', { method: 'POST', headers: { 'Content-Type': 'application/json', ...H }, body: JSON.stringify({ title, url }) });
    if (r.ok) { document.getElementById('lt').value = ''; document.getElementById('lu').value = ''; st('Saved!'); load(); }
  }
  async function startMovie(id) {
    await fetch('/api/start', { method: 'POST', headers: { 'Content-Type': 'application/json', ...H }, body: JSON.stringify({ id }) });
    window.open('/watch', '_blank');
  }
  async function delMovie(id) {
    await fetch('/api/movies/' + encodeURIComponent(id), { method: 'DELETE', headers: H });
    load();
  }
  load();
</script></body></html>`);
}

// Serve Watch-Party player at /watch AND at / when opened inside a Discord Activity
app.get('/watch', (_req, res) => res.send(renderWatchPage()));
app.get('/admin', renderDashboardPage);
app.get('/', (req, res) => {
  if (req.query.frame_id || (req.headers.referer || '').includes('discordsays.com')) {
    return res.send(renderWatchPage());
  }
  return renderDashboardPage(req, res);
});

app.get('/api/movies', checkPassword, (_req, res) => res.json({ movies: listAllMovies() }));
app.post('/api/upload', checkPassword, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Invalid file' });
  res.json({ status: 'ok', filename: req.file.filename });
});
app.post('/api/links', checkPassword, (req, res) => {
  const { title, url } = req.body || {};
  if (!title || !url) return res.status(400).json({ error: 'title and url required' });
  const links = loadSavedLinks();
  links.push({ id: String(Date.now()), title: title.slice(0, 90), url, addedAt: Date.now() });
  saveLinks(links);
  res.json({ status: 'ok' });
});
app.post('/api/start', checkPassword, (req, res) => {
  const movie = listAllMovies().find((m) => m.id === req.body?.id);
  if (!movie) return res.status(404).json({ error: 'Not found' });
  roomState.movieId = movie.id;
  roomState.title = movie.title;
  roomState.src = movie.src;
  roomState.paused = false;
  roomState.currentTime = 0;
  roomState.updatedAt = Date.now();
  broadcastState();
  res.json({ status: 'ok', movie });
});
app.delete('/api/movies/:id', checkPassword, (req, res) => {
  const id = req.params.id;
  if (id.startsWith('file:')) {
    const p = path.join(DATA_DIR, sanitizeName(id.slice(5)));
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } else if (id.startsWith('link:')) {
    saveLinks(loadSavedLinks().filter((l) => l.id !== id.slice(5)));
  }
  res.json({ status: 'deleted' });
});

server.listen(PORT, () => console.log(`Watch-Party Activity + Dashboard running on port ${PORT}`));

// -------------------- Discord Slash Commands --------------------
const commands = [
  new SlashCommandBuilder().setName('playlocalvc').setDescription('Pick a movie from your dashboard to stream in Discord Activity or Watch Room'),
  new SlashCommandBuilder().setName('upload').setDescription('Get your private Movie Upload Dashboard link'),
  new SlashCommandBuilder().setName('pause').setDescription('Pause the movie for everyone'),
  new SlashCommandBuilder().setName('resume').setDescription('Resume the movie for everyone'),
].map((c) => c.toJSON());

const rest = new REST({ version: '10' }).setToken(TOKEN);
await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
console.log('Registered slash commands: /playlocalvc, /upload, /pause, /resume');

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.once('ready', () => console.log(`Watch-Party bot online as ${client.user.tag}`));

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  const baseUrl = PUBLIC_URL.replace(/\/+$/, '');

  if (interaction.commandName === 'upload') {
    const dashUrl = baseUrl
      ? `${baseUrl}/admin?pass=${encodeURIComponent(UPLOAD_PASSWORD)}`
      : 'Set `PUBLIC_URL` in Render Environment Variables first.';
    return interaction.reply({ content: `**Movie Upload Dashboard:** ${dashUrl}`, ephemeral: true });
  }

  if (interaction.commandName === 'pause') {
    roomState.currentTime = getEffectiveTime();
    roomState.paused = true;
    roomState.updatedAt = Date.now();
    broadcastState();
    return interaction.reply(`Paused **${roomState.title || 'current movie'}** for everyone.`);
  }

  if (interaction.commandName === 'resume') {
    roomState.paused = false;
    roomState.updatedAt = Date.now();
    broadcastState();
    return interaction.reply(`Resumed **${roomState.title || 'current movie'}** for everyone.`);
  }

  if (interaction.commandName === 'playlocalvc') {
    const movies = listAllMovies().slice(0, 25);
    if (!movies.length) {
      return interaction.reply({
        content: 'No movies saved yet! Run `/upload` to open your Movie Dashboard.',
        ephemeral: true,
      });
    }

    const menu = new StringSelectMenuBuilder()
      .setCustomId(`wp_${interaction.id}`)
      .setPlaceholder('Choose a movie to stream')
      .addOptions(
        movies.map((m) => ({
          label: m.title.slice(0, 100),
          description: m.sizeMb ? `${m.sizeMb} MB` : 'Direct Link',
          value: m.id.slice(0, 100),
        }))
      );

    const msg = await interaction.reply({
      embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle('Movie Dashboard').setDescription('Pick a movie to stream in your Discord Activity or Watch Room:')],
      components: [new ActionRowBuilder().addComponents(menu)],
      fetchReply: true,
    });

    const collector = msg.createMessageComponentCollector({
      componentType: ComponentType.StringSelect,
      time: 60_000,
      filter: (i) => i.user.id === interaction.user.id,
    });

    collector.on('collect', async (sel) => {
      const movie = movies.find((m) => m.id === sel.values[0]);
      await sel.deferUpdate();
      if (!movie) return;

      roomState.movieId = movie.id;
      roomState.title = movie.title;
      roomState.src = movie.src;
      roomState.paused = false;
      roomState.currentTime = 0;
      roomState.updatedAt = Date.now();
      broadcastState();

      const watchUrl = baseUrl ? `${baseUrl}/watch` : null;
      const embed = new EmbedBuilder()
        .setColor(0x57f287)
        .setTitle(`Now Streaming: ${movie.title}`)
        .setDescription('Launch **Local VC Media Bot** from the **Activities (rocket)** button in your VC — or tap the button below to open in browser!');

      const components = watchUrl
        ? [new ActionRowBuilder().addComponents(new ButtonBuilder().setLabel('Open in Browser').setStyle(ButtonStyle.Link).setURL(watchUrl))]
        : [];

      await interaction.editReply({ embeds: [embed], components });
      collector.stop();
    });
  }
});

client.login(TOKEN);
