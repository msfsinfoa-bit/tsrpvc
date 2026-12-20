// Texas State Roleplay - ONE FILE: website + Discord bot + CAD + radio
// Run: npm i express socket.io discord.js dotenv  &&  node index.js
require('dotenv').config();
const express = require('express'), http = require('http'), crypto = require('crypto'), fs = require('fs');
const { Server } = require('socket.io');
const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder } = require('discord.js');
const E = process.env, PORT = E.PORT || 3000, BASE = E.BASE_URL || 'http://localhost:' + PORT, REDIRECT = E.REDIRECT_URI || BASE + '/callback';
const app = express(), srv = http.createServer(app), io = new Server(srv, { maxHttpBufferSize: 5e6 });
app.use(express.json());

// ---------- tiny JSON database ----------
let db = { staff: {}, announcements: [] };
try { db = JSON.parse(fs.readFileSync('db.json')); } catch {}
const save = () => fs.writeFileSync('db.json', JSON.stringify(db, null, 1));

// ---------- signed cookie sessions ----------
const hmac = b => crypto.createHmac('sha256', E.SESSION_SECRET || 'change-me').update(b).digest('base64url');
const sign = o => { const b = Buffer.from(JSON.stringify(o)).toString('base64url'); return b + '.' + hmac(b); };
const unsign = s => { try { const [b, h] = s.split('.'); if (h === hmac(b)) return JSON.parse(Buffer.from(b, 'base64url')); } catch {} };
const sess = r => { const m = /(?:^|; )tsr=([^;]+)/.exec(r.headers.cookie || ''); return m && unsign(m[1]); };

// ---------- Discord roles ----------
const DEPTS = {}; // NAME -> { guild, role }. Format in .env: PD:GUILDID:ROLEID (or PD:ROLEID for the main server)
(E.DEPT_ROLES || '').split(',').map(x => x.trim()).filter(Boolean).forEach(x => { const a = x.split(':').map(t => t.trim()); DEPTS[a[0]] = a.length > 2 ? { guild: a[1], role: a[2] } : { guild: E.GUILD_ID, role: a[1] }; });
if (E.LEO_ROLE_ID) DEPTS['LEO'] = { guild: E.GUILD_ID, role: E.LEO_ROLE_ID };
if (E.FIRE_ROLE_ID) DEPTS['Fire & Rescue'] = { guild: E.GUILD_ID, role: E.FIRE_ROLE_ID };
const bot = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
const permCache = new Map();
async function perms(id) {
  const v = { inGuild: false, staff: false, dispatch: false, depts: [], why: '' };
  if (!bot.isReady()) { v.why = 'The bot is offline. Check DISCORD_TOKEN and enable Server Members Intent in the Developer Portal.'; return v; }
  const c = permCache.get(id); if (c && Date.now() - c.t < 8000) return c.v;
  const member = async gid => { try { return await (await bot.guilds.fetch(gid)).members.fetch(id); } catch (e) { v.why += 'Server ' + gid + ': ' + e.message + '. '; return null; } };
  const main = await member(E.GUILD_ID);
  if (main) { v.inGuild = true; const has = r => !!r && main.roles.cache.has(r); v.staff = has(E.STAFF_ROLE_ID); v.dispatch = has(E.DISPATCH_ROLE_ID) || has(E.RTO_ROLE_ID); }
  const all = v.staff && E.STAFF_CAD_ACCESS !== 'false';
  for (const d of Object.keys(DEPTS)) {
    if (all) { v.depts.push(d); continue; }
    const m = DEPTS[d].guild === E.GUILD_ID ? main : await member(DEPTS[d].guild);
    if (m && m.roles.cache.has(DEPTS[d].role)) v.depts.push(d);
  }
  if (all) v.dispatch = true;
  if (!v.depts.length && !v.dispatch && !v.why) v.why = 'The bot sees you in the server but you have none of the roles listed in .env (STAFF_ROLE_ID, LEO_ROLE_ID, FIRE_ROLE_ID, DISPATCH_ROLE_ID).';
  permCache.set(id, { t: Date.now(), v }); return v;
}

// ---------- ER:LC API ----------
const erlc = (p, o = {}) => fetch('https://api.policeroleplay.community/v1' + p, { ...o, headers: { 'server-key': E.ERLC_SERVER_KEY || '', 'content-type': 'application/json' } }).then(r => r.json()).catch(() => null);
let players = [], serverInfo = null;
async function poll() {
  const [p, s] = await Promise.all([erlc('/server/players'), erlc('/server')]);
  if (Array.isArray(p)) players = p; if (s && s.Name) serverInfo = s;
  pushUnits();
}
setInterval(poll, 5000);

// ---------- CAD state ----------
const units = {}; // discordId -> unit
let calls = [], callN = 100;
const pushCalls = () => io.to('cad').emit('calls', calls);
const unitsFull = () => Object.values(units).map(u => {
  const p = players.find(x => (x.Player || '').split(':')[0].toLowerCase() === u.roblox.toLowerCase());
  const l = p && p.Location;
  return { ...u, loc: l ? { x: l.LocationX, z: l.LocationZ, street: l.StreetName, postal: l.PostalCode } : null };
});
function pushUnits() {
  const full = unitsFull();
  io.to('dispatch').emit('units', full);
  io.to('cad').except('dispatch').emit('units', full.map(({ loc, ...u }) => u));
}
function removeUnit(id) {
  const u = units[id]; if (!u) return;
  delete units[id];
  for (const sk of io.sockets.sockets.values()) if (sk.u && sk.u.id === id) { if (!(sk.p && sk.p.dispatch)) { sk.leave('ch:' + u.dept); sk.leave('cad'); } sk.emit('removed'); }
  pushUnits();
}
const STATUSES = ['Available', 'Busy', 'En Route', 'On Scene', 'Traffic Stop', 'Off Duty', 'PANIC'];
io.use((s, n) => { const u = sess(s.request); if (!u) return n(new Error('auth')); s.u = u; n(); });
io.on('connection', s => {
  const sync = async () => { s.p = await perms(s.u.id); if (s.p.dispatch) { s.join('dispatch'); s.join('cad'); Object.keys(DEPTS).forEach(d => s.join('ch:' + d)); } return s.p; };
  const ready = sync().catch(e => console.log('perm error:', e.message)).then(() => { s.emit('calls', calls); if (s.p && s.p.dispatch) pushUnits(); });
  const on = (ev, fn) => s.on(ev, async (...a) => { try { await ready; await fn(...a); } catch (e) { console.log('socket error:', e.message); } });
  on('join', async ({ callsign, roblox, dept } = {}) => {
    await sync();
    callsign = String(callsign || '').trim().slice(0, 12); roblox = String(roblox || '').trim().slice(0, 30);
    if (!callsign || !roblox || !s.p.depts.includes(dept)) return s.emit('err', 'You do not have that department role.');
    units[s.u.id] = { id: s.u.id, name: s.u.name, callsign, roblox, dept, status: 'Available' };
    s.join('cad'); s.join('ch:' + dept); s.emit('joined', units[s.u.id]); s.emit('calls', calls); pushUnits();
  });
  on('status', st => { if (units[s.u.id] && STATUSES.includes(st)) { units[s.u.id].status = st; if (st === 'PANIC') io.to('cad').emit('panic', units[s.u.id].callsign); pushUnits(); } });
  on('call:new', c => { if (!s.p.dispatch || !c) return; calls.unshift({ id: ++callN, type: String(c.type || 'Call').slice(0, 40), loc: String(c.loc || '').slice(0, 80), desc: String(c.desc || '').slice(0, 200), units: [] }); pushCalls(); });
  on('call:attach', id => { const u = units[s.u.id], c = calls.find(x => x.id === id); if (u && c && !c.units.includes(u.callsign)) { c.units.push(u.callsign); pushCalls(); } });
  on('call:close', id => { if (!s.p.dispatch) return; calls = calls.filter(x => x.id !== id); pushCalls(); });
  on('leave', () => { delete units[s.u.id]; s.leave('cad'); if (s.p.dispatch) s.join('cad'); pushUnits(); });
  on('ptt', (buf, mime) => {
    const u = units[s.u.id]; if (!u && !s.p.dispatch) return;
    const from = u ? u.callsign : 'DISPATCH';
    (s.p.dispatch ? s.to('cad') : s.to('ch:' + u.dept).to('dispatch')).emit('ptt', { from, buf, mime });
  });
  s.on('disconnect', () => { if (units[s.u.id]) { delete units[s.u.id]; pushUnits(); } });
});

// ---------- Auth ----------
app.get('/login', (q, r) => r.redirect('https://discord.com/oauth2/authorize?' + new URLSearchParams({ client_id: E.CLIENT_ID, redirect_uri: REDIRECT, response_type: 'code', scope: 'identify' })));
app.get('/callback', async (q, r) => {
  try {
    const t = await (await fetch('https://discord.com/api/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: E.CLIENT_ID, client_secret: E.CLIENT_SECRET, grant_type: 'authorization_code', code: q.query.code, redirect_uri: REDIRECT }) })).json();
    const u = await (await fetch('https://discord.com/api/users/@me', { headers: { authorization: 'Bearer ' + t.access_token } })).json();
    const p = await perms(u.id);
    if (!p.inGuild) return r.redirect('/#login?err=server');
    if (p.staff) { db.staff[u.id] = { id: u.id, name: u.global_name || u.username, avatar: u.avatar, since: (db.staff[u.id] || {}).since || Date.now() }; save(); }
    r.setHeader('Set-Cookie', 'tsr=' + sign({ id: u.id, name: u.global_name || u.username, avatar: u.avatar }) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800');
    r.redirect('/');
  } catch { r.redirect('/#login?err=1'); }
});
app.get('/logout', (q, r) => { r.setHeader('Set-Cookie', 'tsr=; Path=/; Max-Age=0'); r.redirect('/'); });

// ---------- API ----------
app.get('/api/me', async (q, r) => { const u = sess(q); r.json(u ? { user: u, ...(await perms(u.id)) } : { user: null }); });
app.get('/api/public', (q, r) => r.json({ server: serverInfo, online: players.length, announcements: db.announcements.slice(0, 5), staff: Object.values(db.staff), invite: E.DISCORD_INVITE || '#', logo: E.LOGO_URL || '', join: E.JOIN_CODE || '', depts: Object.keys(DEPTS), deptLinks: Object.fromEntries((E.DEPT_LINKS || '').split(',').filter(Boolean).map(x => { const i = x.indexOf(':'); return [x.slice(0, i).trim(), x.slice(i + 1).trim()]; })), map: { img: E.MAP_IMAGE || '', min: (E.MAP_MIN || '-3200,-3200').split(',').map(Number), max: (E.MAP_MAX || '3200,3200').split(',').map(Number) } }));

// ---------- Staff API (staff role only) ----------
const needStaff = async (q, r, n) => { const u = sess(q); if (u && (await perms(u.id)).staff) { q.u = u; return n(); } r.status(403).json({ error: 'staff only' }); };
app.get('/api/staff/overview', needStaff, (q, r) => r.json({ units: unitsFull(), calls, players, announcements: db.announcements }));
app.post('/api/staff/unit/remove', needStaff, (q, r) => { removeUnit(String(q.body.id)); r.json({ ok: 1 }); });
app.post('/api/staff/unit/status', needStaff, (q, r) => { const u = units[String(q.body.id)]; if (u && STATUSES.includes(q.body.status)) { u.status = q.body.status; pushUnits(); } r.json({ ok: 1 }); });
app.post('/api/staff/units/clear', needStaff, (q, r) => { Object.keys(units).forEach(removeUnit); r.json({ ok: 1 }); });
app.post('/api/staff/call/close', needStaff, (q, r) => { calls = calls.filter(x => x.id !== Number(q.body.id)); pushCalls(); r.json({ ok: 1 }); });
app.post('/api/staff/announce', needStaff, (q, r) => { const t = String(q.body.text || '').trim().slice(0, 500); if (t) { db.announcements.unshift({ text: t, by: q.u.name, at: Date.now() }); save(); } r.json({ ok: 1 }); });
app.post('/api/staff/announce/delete', needStaff, (q, r) => { db.announcements = db.announcements.filter(a => a.at !== Number(q.body.at)); save(); r.json({ ok: 1 }); });
app.post('/api/staff/command', needStaff, async (q, r) => r.json(await erlc('/server/command', { method: 'POST', body: JSON.stringify({ command: String(q.body.command || '').slice(0, 200) }) }) || { error: 'No response from ER:LC' }));

// ---------- Discord bot ----------
const onReady = async () => { if (onReady.done) return; onReady.done = true;
  bot.user.setActivity('Texas State Roleplay ');
  await new REST().setToken(E.DISCORD_TOKEN).put(Routes.applicationGuildCommands(E.CLIENT_ID, E.GUILD_ID), { body: [
    new SlashCommandBuilder().setName('announce').setDescription('Post a website announcement').addStringOption(o => o.setName('text').setDescription('Message').setRequired(true)).toJSON(),
    new SlashCommandBuilder().setName('units').setDescription('Show active CAD units').toJSON(),
    new SlashCommandBuilder().setName('clearunits').setDescription('Clear all CAD units (staff)').toJSON()] }).catch(e => console.log('Slash command registration failed:', e.message));
  console.log('Bot online as', bot.user.tag); };
bot.once('ready', onReady); bot.once('clientReady', onReady);
bot.on('interactionCreate', async i => {
  if (!i.isChatInputCommand()) return;
  const staff = i.member.roles.cache.has(E.STAFF_ROLE_ID);
  if (i.commandName === 'units') return i.reply(Object.values(units).map(u => '**' + u.callsign + '** (' + u.dept + ') - ' + u.status).join('\n') || 'No active units.');
  if (!staff) return i.reply({ content: 'Staff only.', flags: 64 });
  if (i.commandName === 'announce') { db.announcements.unshift({ text: i.options.getString('text'), by: i.user.username, at: Date.now() }); save(); return i.reply('Posted to the website.'); }
  if (i.commandName === 'clearunits') { Object.keys(units).forEach(removeUnit); return i.reply('CAD cleared.'); }
});

// ---------- Website ----------
const HTML = String.raw`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Texas State Roleplay</title><link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><circle cx=%2250%22 cy=%2250%22 r=%2246%22 fill=%22%23c4161c%22/></svg>">
<style>
:root{--acc:#ffb26b;--glass:rgba(255,255,255,.06);--line:rgba(255,255,255,.14);--r:#ff453a;--g:#30d158}
*{box-sizing:border-box;margin:0}html{scroll-behavior:smooth}
body{font-family:Inter,-apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI",sans-serif;color:#fff;min-height:100vh;padding-bottom:110px;background:radial-gradient(1000px 650px at 50% 60%,rgba(140,28,10,.6) 0,transparent 65%),radial-gradient(700px 500px at 100% 10%,rgba(25,80,40,.4) 0,transparent 60%),radial-gradient(600px 400px at 0 0,rgba(120,60,20,.35) 0,transparent 60%),#0c0705;background-attachment:fixed;overflow-x:hidden}
#snow{position:fixed;inset:0;pointer-events:none;z-index:0}
.lights{position:fixed;top:0;left:0;right:0;height:6px;z-index:5;display:flex;justify-content:space-around;pointer-events:none}
.lights i{width:6px;height:6px;border-radius:50%;animation:blink 1.6s infinite}.lights i:nth-child(4n+1){background:var(--r)}.lights i:nth-child(4n+2){background:#ffd60a;animation-delay:.4s}.lights i:nth-child(4n+3){background:var(--g);animation-delay:.8s}.lights i:nth-child(4n){background:#64d2ff;animation-delay:1.2s}
@keyframes blink{50%{opacity:.25}}
.hd{position:sticky;top:6px;z-index:20;max-width:1100px;margin:0 auto;padding:14px 16px;display:flex;align-items:center;justify-content:space-between}
.logo{display:flex;align-items:center;gap:10px;font-weight:800;font-size:18px;letter-spacing:-.03em}.lgi{width:34px;height:34px;object-fit:contain}
main{position:relative;z-index:2;max-width:1100px;margin:0 auto;padding:20px 16px}
.glass,.card{background:linear-gradient(160deg,rgba(255,255,255,.09),rgba(255,120,60,.05));border:1px solid var(--line);backdrop-filter:blur(28px) saturate(160%);-webkit-backdrop-filter:blur(28px) saturate(160%);border-radius:28px;padding:24px;box-shadow:0 20px 60px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.12)}
.card{transition:transform .25s,box-shadow .25s,border-color .25s}.card:hover{transform:translateY(-4px);border-color:rgba(255,178,107,.45)}
.grid{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr))}
h1{font-size:clamp(34px,6vw,60px);font-weight:800;letter-spacing:-.04em;line-height:1.05}h2{font-size:19px;font-weight:700;margin-bottom:10px;letter-spacing:-.02em}#on{font-size:34px}
.grad{background:linear-gradient(90deg,#ffd9a8,#ff9a55,#ffd9a8);background-size:200% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:flow 5s linear infinite}
@keyframes flow{to{background-position:200% 0}}
.hero{text-align:center;padding:60px 10px 30px}.hero p{opacity:.75;font-size:18px;margin:14px auto 24px;max-width:560px}
.eyebrow{display:inline-block;padding:6px 14px;border-radius:99px;border:1px solid var(--line);background:var(--glass);font-size:12px;letter-spacing:.14em;text-transform:uppercase;margin-bottom:18px}
.btn{display:inline-block;border:0;cursor:pointer;color:#111;font-weight:600;font-size:15px;font-family:inherit;padding:12px 22px;border-radius:999px;background:#fff;transition:.2s;text-decoration:none}
.btn:hover{transform:scale(1.03);box-shadow:0 8px 26px rgba(255,178,107,.35)}.btn:active{transform:scale(.97)}
.btn.g{background:linear-gradient(135deg,#ffc58a,#ff8a3d);color:#1a0b04}.btn.r{background:linear-gradient(135deg,#ff453a,#c4161c);color:#fff}.btn.s{background:var(--glass);border:1px solid var(--line);color:#fff}
input,select,textarea{width:100%;padding:13px 16px;margin:6px 0;border-radius:16px;border:1px solid var(--line);background:rgba(0,0,0,.3);color:#fff;font:inherit;outline:0;transition:.2s}input:focus,select:focus,textarea:focus{border-color:var(--acc);box-shadow:0 0 0 4px rgba(255,178,107,.18)}option{color:#000}
.dock{position:fixed;bottom:max(16px,env(safe-area-inset-bottom));left:50%;transform:translateX(-50%);z-index:30;display:flex;gap:4px;padding:8px;border-radius:999px;background:rgba(28,18,14,.6);border:1px solid var(--line);backdrop-filter:blur(30px) saturate(180%);-webkit-backdrop-filter:blur(30px) saturate(180%);box-shadow:0 14px 40px rgba(0,0,0,.55)}
.dock a{color:#fff;text-decoration:none;padding:10px 16px;border-radius:999px;font-size:11px;font-weight:600;text-align:center;opacity:.65;transition:.25s;cursor:pointer}.dock a.on{background:rgba(255,178,107,.2);color:#ffc994;opacity:1}
.dock svg{width:22px;height:22px;display:block;margin:0 auto 4px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;transition:.25s}.dock a:hover svg{transform:translateY(-3px)}
.page{display:none;animation:in .5s}.page.on{display:block}@keyframes in{from{opacity:0;transform:translateY(24px) scale(.98)}}
.rv{opacity:0;transform:translateY(34px);transition:.7s cubic-bezier(.2,.8,.2,1)}.rv.v{opacity:1;transform:none}
.av{width:32px;height:32px;border-radius:50%;object-fit:cover;vertical-align:middle;margin-right:8px;border:2px solid var(--acc)}
.pill{display:inline-block;padding:4px 12px;border-radius:999px;font-size:12px;font-weight:700;background:rgba(48,209,88,.22);color:#7dffa0}.pill.P{background:rgba(255,69,58,.35);color:#ff9f98;animation:blink 1s infinite}
table{width:100%;border-collapse:collapse}td,th{padding:10px;text-align:left;border-bottom:1px solid var(--line);font-size:14px}th{font-size:11px;letter-spacing:.08em;text-transform:uppercase;opacity:.6;font-weight:600}
#map{position:relative;height:460px;border-radius:22px;overflow:hidden;background:#1b2a3a center/cover}.dot{position:absolute;transform:translate(-50%,-50%);padding:3px 8px;border-radius:99px;background:var(--r);font:700 11px sans-serif;box-shadow:0 0 0 4px rgba(255,69,58,.3);transition:left 1s,top 1s}
.ptt{width:130px;height:130px;border-radius:50%;font-size:17px;margin:10px auto;display:block}.ptt.live{background:linear-gradient(135deg,#30d158,#0f8f3a);color:#fff;animation:pulse .8s infinite}@keyframes pulse{50%{box-shadow:0 0 0 22px rgba(48,209,88,0)}}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.row>*{flex:1}
.authwrap{display:flex;justify-content:center;padding:20px 0}.authcard{width:100%;max-width:470px;text-align:center;padding:40px 34px}.authcard h1{font-size:34px;margin:22px 0 10px}.authcard p{opacity:.75}
.logobox{width:76px;height:76px;margin:0 auto;border-radius:22px;border:1px solid var(--line);background:rgba(255,255,255,.06);display:flex;align-items:center;justify-content:center}.logobox img{width:48px;height:48px;object-fit:contain}
.alert{border:1px solid rgba(255,69,58,.45);background:rgba(255,69,58,.12);border-radius:14px;padding:12px 14px;margin:18px 0 14px;font-size:14px;text-align:left;display:none}
.btn.wh{display:block;margin-top:18px;padding:15px;box-shadow:none}.ul{list-style:none;text-align:left;margin:22px 0 0;padding:0;font-size:14px;opacity:.8;display:grid;gap:12px}
</style></head><body>
<canvas id="snow"></canvas><div class="lights" id="lights"></div>
<header class="hd"><div class="logo" id="lg"></div><div id="auth"></div></header>
<main>
<section class="page on" id="home"><div class="hero"><h1 class="rv">Welcome to <span class="grad">Texas State Roleplay</span></h1><p class="rv">A festive, realistic ER:LC roleplay community. Join the fun this Christmas season.</p>
<div class="row rv" style="justify-content:center;flex:none"><a class="btn" id="invite" style="flex:none">Join Discord</a><a class="btn g" href="#cad" style="flex:none">Open CAD</a></div></div>
<div class="grid"><div class="card rv"><h2 id="on">–</h2><p>Players in-game now</p></div><div class="card rv"><h2>Events</h2><p>Seasonal sessions & giveaways.</p></div><div class="card rv"><h2>Real CAD</h2><p>Live units, map & radio.</p></div></div>
<h2 style="margin-top:34px" class="rv">Announcements</h2><div id="ann" class="grid"></div></section>

<section class="page" id="info"><h2 class="rv">Server Info</h2><div class="grid"><div class="card rv"><h2>Rules</h2><ol style="padding-left:20px;line-height:1.7"><li>Respect all players and staff.</li><li>No FRP, RDM, VDM or cop baiting.</li><li>Follow staff instructions at all times.</li><li>Use your CAD callsign and keep radio traffic clear.</li><li>No trolling, exploiting or combat logging.</li><li>Keep it realistic and festive. Have fun!</li></ol></div><div class="card rv"><h2>How to join</h2><p>Join the Roblox ER:LC server with code <b id="jc"></b>.</p></div><div class="card rv"><h2>Departments</h2><div id="dl" class="row" style="flex:none"></div><p style="opacity:.7;margin-top:8px">Join a department Discord to get its role and unlock the CAD.</p></div></div></section>

<section class="page" id="login"><div class="row" style="justify-content:flex-end;flex:none"><a class="btn s" style="flex:none" href="#home">Back to home</a></div><div class="authwrap"><div class="glass authcard"><div class="logobox" id="lb"></div><h1>Sign in to <span class="grad">Texas State Roleplay</span></h1><p>One Discord sign-in for the website, your dashboard and the CAD.</p><div class="alert" id="lerr"></div><a class="btn wh" href="/login">Continue with Discord</a><a class="btn s" id="linv" target="_blank" style="display:block;margin-top:10px">Join our Discord server</a><ul class="ul"><li>We only read your Discord name and picture</li><li>You must be in our Discord server to sign in</li><li>Your server roles decide which CAD departments and Dispatch tools you can open</li></ul></div></div></section>
<section class="page" id="staff"><h2 class="rv">Staff Dashboard</h2><div id="staffbody"></div></section>
<section class="page" id="cad"><h2 class="rv">CAD</h2><div id="cadbody"></div></section>
<section class="page" id="credits"><h2 class="rv">Credits</h2><div class="grid"><div class="card rv"><h2>Ownership</h2><p><b>RedNight</b> & <b>Ducky</b></p><p style="opacity:.7">Server owners</p></div><div class="card rv"><h2>Website</h2><p><b>ducky.orgg</b></p><p style="opacity:.7">Website developer & ownership</p></div></div><h2 style="margin-top:30px" class="rv">Staff Team</h2><div class="grid" id="stafflist"></div></section>
</main>
<nav class="dock"><a href="#home" data-t="home"><svg viewBox="0 0 24 24"><path d="M3 11l9-8 9 8M5 10v10h14V10"/></svg>Home</a><a href="#info" data-t="info"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></svg>Info</a><a href="#cad" data-t="cad"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>CAD</a><a href="#credits" data-t="credits"><svg viewBox="0 0 24 24"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/></svg>Credits</a></nav>
<script src="/socket.io/socket.io.js"></script>
<script>
var $=function(s){return document.querySelector(s)},ME={user:null},PUB={},sock=null,UN=[],ST=JSON.parse(localStorage.tsr||'{"key":"Space","vol":1,"beep":true}');
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function av(u){return u.avatar?'<img class="av" src="https://cdn.discordapp.com/avatars/'+u.id+'/'+u.avatar+'.png?size=64">':'<span class="av" style="display:inline-block;background:#444"></span>'}
// snow
var cv=$('#snow'),cx=cv.getContext('2d'),F=[];function rs(){cv.width=innerWidth;cv.height=innerHeight}rs();onresize=rs;
for(var i=0;i<130;i++)F.push({x:Math.random()*innerWidth,y:Math.random()*innerHeight,r:Math.random()*3+1,s:Math.random()*1+.4,d:Math.random()*6});
(function a(t){cx.clearRect(0,0,cv.width,cv.height);cx.fillStyle='rgba(255,255,255,.85)';F.forEach(function(f){f.y+=f.s;f.x+=Math.sin(t/1200+f.d)*.6;if(f.y>cv.height){f.y=-5;f.x=Math.random()*cv.width}cx.beginPath();cx.arc(f.x,f.y,f.r,0,7);cx.fill()});requestAnimationFrame(a)})(0);
for(var i=0;i<26;i++)$('#lights').appendChild(document.createElement('i'));
// scroll reveal + tilt
var io2=new IntersectionObserver(function(e){e.forEach(function(x){if(x.isIntersecting)x.target.classList.add('v')})},{threshold:.1});
function reveal(){document.querySelectorAll('.rv').forEach(function(e){io2.observe(e)})}
document.addEventListener('mousemove',function(e){var c=e.target.closest&&e.target.closest('.card');if(!c)return;var b=c.getBoundingClientRect();c.style.transform='perspective(700px) rotateY('+((e.clientX-b.left)/b.width-.5)*5+'deg) rotateX('+(-((e.clientY-b.top)/b.height-.5))*5+'deg) translateY(-4px)'});
document.addEventListener('mouseout',function(e){var c=e.target.closest&&e.target.closest('.card');if(c)c.style.transform=''});
// tabs
function route(){var h=(location.hash||'#home').slice(1),t=h.split('?')[0];if(!$('#'+t))t='home';if(t=='staff'&&!ME.staff)t='home';if(t=='login'&&ME.user){location.hash='home';return}var le=$('#lerr');if(le)le.textContent=h.indexOf('server')>0?'You must be a member of our Discord server to sign in. Join the server, then try again.':"Discord sign-in didn't finish. Please try again.";le.style.display=h.indexOf('err')>0?'block':'none';document.querySelectorAll('.page').forEach(function(p){p.classList.toggle('on',p.id==t)});document.querySelectorAll('.dock a').forEach(function(a){a.classList.toggle('on',a.dataset.t==t)});reveal();if(t=='cad')renderCad();if(t=='staff')renderStaff()}
onhashchange=route;
// data
function logoHTML(){return PUB.logo?'<img class="lgi" src="'+esc(PUB.logo)+'">':'<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round"><path d="M12 2v20M3.3 7l17.4 10M3.3 17L20.7 7"/></svg>'}
async function load(){ME=await (await fetch('/api/me')).json();PUB=await (await fetch('/api/public')).json();
$('#auth').innerHTML=ME.user?av(ME.user)+esc(ME.user.name)+' <a class="btn s" style="padding:8px 14px;margin-left:8px" href="/logout">Log out</a>':'<a class="btn s" href="#login">Sign in</a>';
$('#lg').innerHTML=logoHTML()+'<span>Texas State Roleplay</span>';$('#lb').innerHTML=logoHTML();var ot=$('#stafftab');if(ot)ot.remove();if(ME.staff)document.querySelector('.dock a[data-t="credits"]').insertAdjacentHTML('beforebegin','<a href="#staff" data-t="staff" id="stafftab"><svg viewBox="0 0 24 24"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/></svg>Staff</a>');$('#invite').href=PUB.invite;$('#linv').href=PUB.invite;$('#on').textContent=PUB.online+' online';$('#jc').textContent=PUB.join||'—';$('#dl').innerHTML=PUB.depts.map(function(d){var l=PUB.deptLinks[d];return'<a class="btn s" style="flex:none;padding:9px 16px" '+(l?'href="'+esc(l)+'" target="_blank"':'')+'>'+esc(d)+'</a>'}).join('');
$('#ann').innerHTML=PUB.announcements.map(function(a){return'<div class="card rv"><p>'+esc(a.text)+'</p><p style="opacity:.6;margin-top:8px;font-size:12px">— '+esc(a.by)+' · '+new Date(a.at).toLocaleDateString()+'</p></div>'}).join('')||'<div class="card">No announcements yet.</div>';
$('#stafflist').innerHTML=PUB.staff.map(function(s){return'<div class="card rv">'+av(s)+esc(s.name)+'<p style="opacity:.6;font-size:12px;margin-top:6px">Signed up '+new Date(s.since).toLocaleDateString()+'</p></div>'}).join('')||'<div class="card">Staff appear here after logging in to the dashboard.</div>';
route()}
function lock(m){return'<div class="card" style="text-align:center"><h2>'+m+'</h2>'+(ME.user?'':'<a class="btn s" href="#login">Sign in</a>')+'</div>'}
// staff dashboard
var SB=false;
function renderStaff(){var b=$('#staffbody');if(!ME.staff){b.innerHTML='';return}
if(!SB){SB=true;var big='style="font-size:34px;font-weight:800"';b.innerHTML='<div class="grid" style="margin-bottom:16px"><div class="card"><h2>Active units</h2><div id="sn" '+big+'>-</div></div><div class="card"><h2>Open calls</h2><div id="sk" '+big+'>-</div></div><div class="card"><h2>Players in-game</h2><div id="sy" '+big+'>-</div></div></div>'
+'<div class="card" style="margin-bottom:16px"><div class="row" style="margin-bottom:10px"><h2 style="flex:3;margin:0">Active units</h2><button class="btn r" style="flex:none" onclick="staffAct(\'units/clear\',{},\'Remove ALL units from the CAD?\')">Remove all</button></div><div style="overflow-x:auto"><table id="su"></table></div></div>'
+'<div class="card" style="margin-bottom:16px"><h2>Calls</h2><table id="sc"></table></div>'
+'<div class="grid" style="margin-bottom:16px"><div class="card"><h2>Post announcement</h2><textarea id="at" rows="3" placeholder="Announcement..."></textarea><button class="btn g" onclick="ann()">Post</button><table id="sa" style="margin-top:12px"></table></div><div class="card"><h2>ER:LC command</h2><input id="cm" placeholder=":m Server restart in 5 minutes"><button class="btn g" onclick="cmd()">Send</button><p id="cr" style="margin-top:8px;font-size:13px;opacity:.8"></p></div></div>'
+'<div class="card"><h2>Players in-game</h2><div style="overflow-x:auto"><table id="sp"></table></div></div>'}
refreshStaff()}
async function staffAct(path,body,msg){if(msg&&!confirm(msg))return;await fetch('/api/staff/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body||{})});refreshStaff()}
async function refreshStaff(){if(!ME.staff||!$('#su'))return;var r=await fetch('/api/staff/overview');if(!r.ok)return;var o=await r.json();
$('#sn').textContent=o.units.length;$('#sk').textContent=o.calls.length;$('#sy').textContent=o.players.length;
$('#su').innerHTML='<tr><th>Callsign</th><th>Member</th><th>Dept</th><th>Status</th><th>Location</th><th></th></tr>'+(o.units.map(function(u){return'<tr><td>'+esc(u.callsign)+'</td><td>'+esc(u.name)+' ('+esc(u.roblox)+')</td><td>'+esc(u.dept)+'</td><td><span class="pill '+(u.status=='PANIC'?'P':'')+'">'+esc(u.status)+'</span></td><td>'+(u.loc?esc(u.loc.street||'')+' '+esc(u.loc.postal||''):'-')+'</td><td style="white-space:nowrap">'+(u.status=='PANIC'?'<button class="btn s" style="padding:6px 12px" onclick="staffAct(\'unit/status\',{id:\''+esc(u.id)+'\',status:\'Available\'})">Clear panic</button> ':'')+'<button class="btn r" style="padding:6px 12px" onclick="staffAct(\'unit/remove\',{id:\''+esc(u.id)+'\'})">Remove</button></td></tr>'}).join('')||'<tr><td colspan="6">No active units.</td></tr>');
$('#sc').innerHTML='<tr><th>#</th><th>Type</th><th>Location</th><th>Units</th><th></th></tr>'+(o.calls.map(function(c){return'<tr><td>'+c.id+'</td><td>'+esc(c.type)+'</td><td>'+esc(c.loc)+'</td><td>'+c.units.map(esc).join(', ')+'</td><td><button class="btn r" style="padding:6px 12px" onclick="staffAct(\'call/close\',{id:'+c.id+'})">Close</button></td></tr>'}).join('')||'<tr><td colspan="5">No open calls.</td></tr>');
$('#sa').innerHTML=o.announcements.map(function(a){return'<tr><td>'+esc(a.text)+'<br><small style="opacity:.6">'+esc(a.by)+'</small></td><td><button class="btn s" style="padding:6px 12px" onclick="staffAct(\'announce/delete\',{at:'+a.at+'});load()">Delete</button></td></tr>'}).join('');
$('#sp').innerHTML='<tr><th>Name</th><th>Team</th><th>Permission</th><th>Callsign</th></tr>'+o.players.map(function(x){return'<tr><td>'+esc((x.Player||'').split(':')[0])+'</td><td>'+esc(x.Team)+'</td><td>'+esc(x.Permission)+'</td><td>'+esc(x.Callsign||'')+'</td></tr>'}).join('')}
async function ann(){var t=$('#at').value;if(!t.trim())return;await staffAct('announce',{text:t});$('#at').value='';load()}
async function cmd(){var r=await (await fetch('/api/staff/command',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({command:$('#cm').value})})).json();$('#cr').textContent=r&&r.error?r.error:'Command sent.'}
setInterval(function(){if(ME.staff&&location.hash=='#staff')refreshStaff()},4000);
// CAD
var MY=null,SET=false;
function renderCad(){var b=$('#cadbody');if(!ME.user){b.innerHTML=lock('Login required');return}
if(!ME.depts.length&&!ME.dispatch){b.innerHTML=lock(ME.inGuild?'No LEO, Fire & Rescue or Dispatch role found on your account':'We could not find you in the Discord server')+'<p style="opacity:.6;text-align:center;margin-top:12px;font-size:13px">'+esc(ME.why||'')+'</p>';return}
if(!sock){sock=io();sock.on('units',function(u){UN=u;drawUnits()});sock.on('joined',function(u){MY=u;renderCad()});sock.on('err',function(m){alert(m)});sock.on('ptt',play);sock.on('removed',function(){MY=null;SET=false;renderCad()});sock.on('calls',function(c){CALLS=c;drawCalls()});sock.on('panic',function(c){beep(1200);setTimeout(function(){beep(1200)},200);var d=document.createElement('div');d.className='glass';d.style.cssText='position:fixed;top:70px;left:50%;transform:translateX(-50%);z-index:99;background:rgba(255,69,58,.6)';d.textContent='PANIC: '+c;document.body.appendChild(d);setTimeout(function(){d.remove()},6000)})}
if(SET){return settings()}
var h='<div class="row" style="margin-bottom:14px"><div style="flex:3">'+ME.depts.map(function(d){return'<span class="pill" style="margin-right:6px">'+esc(d)+'</span>'}).join('')+(ME.dispatch?'<span class="pill" style="background:rgba(255,178,107,.25);color:#ffc994">Dispatch</span>':'')+'</div><button class="btn s" style="flex:none" onclick="SET=true;renderCad()">Settings</button></div>';
if(!MY&&ME.depts.length)h+='<div class="card" style="margin-bottom:16px"><h2>Join CAD</h2><select id="dp">'+ME.depts.map(function(d){return'<option>'+esc(d)+'</option>'}).join('')+'</select><input id="cs" placeholder="Callsign (e.g. 1A-12)"><input id="rb" placeholder="Roblox username"><button class="btn g" onclick="joinCad()">Join</button></div>';
{if(MY)h+='<div class="card"><h2>'+esc(MY.callsign)+' · '+esc(MY.dept)+'</h2><div class="row">'+['Available','Busy','En Route','On Scene','Traffic Stop','Off Duty','PANIC'].map(function(s){return'<button class="btn '+(s=='PANIC'?'r':'s')+'" style="flex:none;padding:9px 14px" onclick="sock.emit(\'status\',\''+s+'\')">'+s+'</button>'}).join('')+'<button class="btn s" style="flex:none" onclick="sock.emit(\'leave\');MY=null;renderCad()">Leave</button></div></div>';
h+='<button class="btn ptt" id="ptt">HOLD<br>'+ST.key+'</button>';
if(ME.dispatch)h+='<div class="card" style="margin-bottom:16px"><h2>Live Map</h2><div id="map"></div></div>';
h+='<div class="card" style="margin-bottom:16px"><h2>Calls</h2>'+(ME.dispatch?'<div class="row"><input id="ct" placeholder="Type"><input id="cl" placeholder="Location"><input id="cd" placeholder="Details"><button class="btn" style="flex:none" onclick="newCall()">Create</button></div>':'')+'<table id="cl2"></table></div><div class="card"><h2>Active Units</h2><table id="ut"></table></div>'}
b.innerHTML=h;drawUnits();drawCalls();pttInit()}
function joinCad(){sock.emit('join',{dept:$('#dp').value,callsign:$('#cs').value,roblox:$('#rb').value})}
var CALLS=[];
function newCall(){sock.emit('call:new',{type:$('#ct').value,loc:$('#cl').value,desc:$('#cd').value});$('#ct').value=$('#cl').value=$('#cd').value=''}
function drawCalls(){var t=$('#cl2');if(t)t.innerHTML='<tr><th>#</th><th>Type</th><th>Location</th><th>Units</th><th></th></tr>'+CALLS.map(function(c){return'<tr><td>'+c.id+'</td><td>'+esc(c.type)+'<br><small>'+esc(c.desc)+'</small></td><td>'+esc(c.loc)+'</td><td>'+c.units.map(esc).join(', ')+'</td><td>'+(MY?'<button class="btn s" style="padding:6px 12px" onclick="sock.emit(\'call:attach\','+c.id+')">Attach</button> ':'')+(ME.dispatch?'<button class="btn" style="padding:6px 12px" onclick="sock.emit(\'call:close\','+c.id+')">Close</button>':'')+'</td></tr>'}).join('')}
function drawUnits(){var t=$('#ut');if(t)t.innerHTML='<tr><th>Callsign</th><th>Dept</th><th>Status</th>'+(ME.dispatch?'<th>Location</th>':'')+'</tr>'+UN.map(function(u){return'<tr><td>'+esc(u.callsign)+'</td><td>'+esc(u.dept)+'</td><td><span class="pill '+(u.status=='PANIC'?'P':'')+'">'+u.status+'</span></td>'+(ME.dispatch?'<td>'+(u.loc?esc(u.loc.street||'')+' '+esc(u.loc.postal||''):'—')+'</td>':'')+'</tr>'}).join('');
var m=$('#map');if(m){var M=PUB.map;if(M.img)m.style.backgroundImage='url('+M.img+')';m.innerHTML=UN.filter(function(u){return u.loc}).map(function(u){return'<div class="dot" style="left:'+(u.loc.x-M.min[0])/(M.max[0]-M.min[0])*100+'%;top:'+(1-(u.loc.z-M.min[1])/(M.max[1]-M.min[1]))*100+'%">'+esc(u.callsign)+'</div>'}).join('')}}
// radio / PTT
var rec=null,stream=null,AC=null;
function beep(f){if(!ST.beep)return;AC=AC||new AudioContext();var o=AC.createOscillator(),g=AC.createGain();o.frequency.value=f;g.gain.value=.08*ST.vol;o.connect(g);g.connect(AC.destination);o.start();o.stop(AC.currentTime+.08)}
async function pttStart(){if(rec||(!MY&&!ME.dispatch))return;try{stream=stream||await navigator.mediaDevices.getUserMedia({audio:true})}catch(e){return alert('Mic blocked')}
var ch=[];rec=new MediaRecorder(stream);rec.ondataavailable=function(e){ch.push(e.data)};rec.onstop=async function(){var bl=new Blob(ch,{type:rec.mimeType});sock.emit('ptt',await bl.arrayBuffer(),rec.mimeType);rec=null};rec.start();beep(900);var p=$('#ptt');if(p)p.classList.add('live')}
function pttStop(){if(rec&&rec.state=='recording'){rec.stop();beep(600)}var p=$('#ptt');if(p)p.classList.remove('live')}
function pttInit(){var p=$('#ptt');if(!p)return;p.onmousedown=p.ontouchstart=function(e){e.preventDefault();pttStart()};p.onmouseup=p.onmouseleave=p.ontouchend=pttStop}
document.addEventListener('keydown',function(e){if(e.code==ST.key&&!e.repeat&&e.target.tagName!='INPUT'&&location.hash=='#cad'){e.preventDefault();pttStart()}});
document.addEventListener('keyup',function(e){if(e.code==ST.key)pttStop()});
function play(m){var a=new Audio(URL.createObjectURL(new Blob([m.buf],{type:m.mime})));a.volume=Math.min(1,ST.vol);beep(700);a.play()}
function settings(){var b=$('#cadbody');b.innerHTML='<div class="card"><h2>Settings</h2><p>Push-to-talk key</p><button class="btn s" id="kb">'+ST.key+' (click to rebind)</button><p style="margin-top:14px">Radio volume</p><input type="range" id="vo" min="0" max="1" step=".05" value="'+ST.vol+'"><label><input type="checkbox" id="bp" style="width:auto" '+(ST.beep?'checked':'')+'> Radio beeps</label><br><br><button class="btn g" onclick="SET=false;renderCad()">Done</button></div>';
$('#kb').onclick=function(){this.textContent='Press a key...';var h=function(e){e.preventDefault();ST.key=e.code;sv();document.removeEventListener('keydown',h,true);settings()};document.addEventListener('keydown',h,true)};
$('#vo').oninput=function(){ST.vol=+this.value;sv()};$('#bp').onchange=function(){ST.beep=this.checked;sv()}}
function sv(){localStorage.tsr=JSON.stringify(ST)}
load();setInterval(function(){fetch('/api/public').then(function(r){return r.json()}).then(function(p){PUB=p;$('#on').textContent=p.online+' online'})},15000);
</script></body></html>`;
app.get('/', (q, r) => r.type('html').send(HTML));

process.on('unhandledRejection', e => console.log('Error:', e && e.message));
bot.login(E.DISCORD_TOKEN).catch(e => console.log('BOT LOGIN FAILED:', e.message, '- check DISCORD_TOKEN and enable Server Members Intent'));
srv.listen(PORT, () => { console.log('Site running on ' + BASE); poll(); });