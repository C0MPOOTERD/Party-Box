const express = require('express'), http = require('http'), path = require('path');
const { WebSocketServer } = require('ws');

const app = express();
app.get('/', (_, r) => r.sendFile(path.join(__dirname, 'index.html')));
app.get('/health', (_, r) => r.send('ok'));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 1e6 });
const rooms = {};

// ---------- helpers ----------
const rnd = a => a[Math.floor(Math.random() * a.length)];
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const clip = (s, n) => String(s ?? '').replace(/[<>]/g, '').trim().slice(0, n);
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const uid = () => Math.random().toString(36).slice(2, 10);
const newCode = () => { let c; do c = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.random() * 24 | 0]).join(''); while (rooms[c]); return c; };
const nm = (room, id) => (room.players.find(p => p.id === id) || {}).name || '?';
const score = (room, id, n) => { const p = room.players.find(x => x.id === id); if (p) p.score += n; };
const AVS = ['😀','😎','🤠','🦄','🐸','🐙','🦊','🤖','👻','🐼','🔥','🍕'];
const waitPv = msg => () => ({ kind: 'wait', msg });

// ---------- room core ----------
function push(room, all = true) {
  const pub = room.players.map(p => ({ id: p.id, name: p.name, score: p.score, on: !!p.ws, av: p.av, done: room.need.has(p.id) && room.done.has(p.id) }));
  send(room.host, { t: 'view', role: 'host', code: room.code, game: room.game, deadline: room.deadline, players: pub, ...room.hv });
  if (all) room.players.forEach(p => pushP(room, p));
}
function pushP(room, p) {
  send(p.ws, { t: 'view', role: 'player', code: room.code, game: room.game, me: { id: p.id, name: p.name, score: p.score, av: p.av }, deadline: room.deadline, submitted: room.done.has(p.id), ...room.pv(p) });
}
function fire(room) { clearTimeout(room.timer); const cb = room.cb; room.cb = null; if (cb) cb(); }
function setPhase(room, o) {
  clearTimeout(room.timer);
  const tok = ++room.tok;
  room.hv = o.hv || {};
  room.pv = o.pv || waitPv('Look at the big screen!');
  room.done = new Set();
  room.accept = o.accept || null;
  room.need = o.need || new Set(room.players.map(p => p.id));
  room.cb = o.cb || null;
  room.deadline = o.secs ? Date.now() + o.secs * 1000 : null;
  if (o.secs) room.timer = setTimeout(() => { if (room.tok === tok) fire(room); }, o.secs * 1000);
  push(room, true);
  if (o.accept && room.need.size === 0) setTimeout(() => { if (room.tok === tok) fire(room); }, 600);
}
function mark(room, p) {
  room.done.add(p.id); push(room, false);
  if ([...room.need].every(id => room.done.has(id))) fire(room);
}
function menu(room) {
  room.game = null;
  setPhase(room, { hv: { screen: 'menu' }, pv: waitPv('The host is picking a game…') });
}
function pick(room, g) {
  room.game = g; room.players.forEach(p => p.score = 0);
  setPhase(room, { hv: { screen: 'lobby', min: G[g].min }, pv: waitPv("You're in! Waiting for the host to start…") });
}
function board(room, final, cb) {
  setPhase(room, { hv: { screen: 'board', final }, pv: waitPv(final ? 'Game over! Look at the big screen.' : 'Scores are up!'), secs: final ? 0 : 6, cb: final ? null : cb });
}

// Head-to-head voting used by Quip Clash, Shirt Showdown, Job Jam
function duels(room, matches, mult, next) {
  let i = 0;
  const clean = x => ({ text: x.text, img: x.img, color: x.color });
  const show = () => {
    if (i >= matches.length) return next();
    const m = matches[i], au = new Set(m.items.flatMap(x => x.authors));
    room.votes = {};
    setPhase(room, {
      accept: 'vote', secs: 30,
      need: new Set(room.players.filter(p => !au.has(p.id)).map(p => p.id)),
      hv: { screen: 'duel', prompt: m.prompt, items: m.items.map(clean), n: i + 1, of: matches.length },
      pv: p => au.has(p.id) ? { kind: 'wait', msg: 'Your entry is up! Sit tight 😎' } : { kind: 'choose', prompt: m.prompt, choices: m.items.map(clean) },
      cb: () => reveal(m)
    });
  };
  const reveal = m => {
    const c = m.items.map(() => 0);
    Object.values(room.votes).forEach(v => c[v]++);
    const tot = c[0] + c[1], mx = Math.max(...c);
    m.items.forEach((x, k) => {
      let pts = c[k] * 100 * mult;
      if (tot > 1 && c[k] === tot) pts += 100 * mult; // sweep bonus
      new Set(x.authors).forEach(a => score(room, a, pts));
    });
    setPhase(room, {
      secs: 6,
      hv: { screen: 'duel', reveal: true, prompt: m.prompt, n: i + 1, of: matches.length,
        items: m.items.map((x, k) => ({ ...clean(x), votes: c[k], win: tot > 0 && c[k] === mx, by: [...new Set(x.authors)].map(a => nm(room, a)).join(' + ') })) },
      cb: () => { i++; show(); }
    });
  };
  show();
}
const pairUp = (arr, prompt) => { const m = []; for (let i = 0; i < arr.length; i += 2) m.push({ prompt, items: [arr[i], arr[i + 1] || arr[0]] }); return m; };

// ---------- content ----------
const QUIP = ["The worst name for a pet goldfish", "Something you shouldn't say to a bank robber", "A terrible slogan for a dentist", "The real reason the dinosaurs left", "What the moon is secretly thinking", "A bad thing to hear from your GPS", "The worst superpower to have at a wedding", "A rejected flavor of ice cream", "What your cat does when you leave", "The most awkward thing to yell in a library", "A great name for a haunted bakery", "Something you'd regret putting on a résumé", "The worst time to get the hiccups", "A terrible theme for a birthday party", "What's really in the mystery meat", "An unexpected use for a traffic cone", "Worst advice from a fortune cookie", "Something a pirate would complain about", "A bad name for a baby", "The weirdest thing to find in your cereal"];
const TKO = ["Something a grandma would print on her shirt", "A slogan for a nervous superhero", "Your motto if you were a pigeon", "A shirt for people who love Mondays (liars)", "The tagline on a haunted gym's merch", "Words to wear on a first date", "A slogan for a very lazy ninja", "What a robot would print on its hoodie", "A shirt for a cheese festival", "A band name for dads", "The shirt you wear to an awkward family reunion", "A protest slogan from your houseplants"];
const HINTS = ["a sneaky raccoon", "a sad sandwich", "a dancing skeleton", "a fancy potato", "a confused alien", "a flying taco", "a grumpy cloud", "a wizard cat", "a robot chef", "a sleepy volcano"];
const COLORS = ['#e63946', '#2a9d8f', '#f4a261', '#457b9d', '#9b5de5', '#333333'];
const JQ = ["A weird skill you have", "Something you'd find in a haunted attic", "A very specific fear", "What you say when you stub your toe", "Your signature dance move", "A cheese-based superhero name", "An unusual hobby", "Something you'd never lend a friend", "A smell you'd tolerate", "Your last meal, but fancier"];
const JOBS = [{ job: "Astronaut", q: "Why should we hire you for this mission?" }, { job: "Kindergarten Teacher", q: "How do you handle a classroom emergency?" }, { job: "Bank Teller", q: "What's your biggest weakness?" }, { job: "Fancy Restaurant Chef", q: "Describe your cooking philosophy." }, { job: "Museum Night Guard", q: "What would you do if a statue moved?" }, { job: "Wedding DJ", q: "What's your proudest moment?" }];
const FILL = ["I", "my", "and", "the", "with", "is", "a", "because", "you", "will", "but", "very", "to", "of"];
const FAKEQ = [{ q: "How much do you enjoy pineapple on pizza?", lo: "Disgusting", hi: "Love it" }, { q: "How scared are you of spiders?", lo: "Not at all", hi: "Terrified" }, { q: "How good are you at karaoke?", lo: "Awful", hi: "Superstar" }, { q: "How early do you wake up on weekends?", lo: "Noon or later", hi: "Crack of dawn" }, { q: "How much do you trust self-checkout machines?", lo: "Never", hi: "Fully" }, { q: "How many snacks could you eat right now?", lo: "None", hi: "All of them" }, { q: "How good is your sense of direction?", lo: "Always lost", hi: "Human compass" }, { q: "How messy is your room?", lo: "Spotless", hi: "Disaster zone" }];

// ---------- games ----------
const G = {};

// Quip Clash: head-to-head answers to prompts
G.quip = {
  min: 3,
  start(room) { room.round = 0; this.round(room); },
  round(room) {
    if (++room.round > 2) return board(room, true);
    const ids = shuffle(room.players.map(p => p.id)), n = ids.length, ps = shuffle(QUIP);
    const tasks = {}; ids.forEach(i => tasks[i] = []);
    const qs = ids.map((_, k) => ({ prompt: ps[k % ps.length], a: [ids[k], ids[(k + 1) % n]], ans: {} }));
    qs.forEach((q, k) => q.a.forEach(id => tasks[id].push(k)));
    room.qs = qs; room.tasks = tasks;
    setPhase(room, {
      accept: 'submit', secs: 75,
      hv: { screen: 'wait', title: `Round ${room.round}: write your funniest answers!`, sub: 'Check your phone' },
      pv: p => ({ kind: 'texts', max: 60, tasks: tasks[p.id].map(k => ({ prompt: qs[k].prompt })) }),
      cb: () => this.vote(room)
    });
  },
  submit(room, p, d) { (room.tasks[p.id] || []).forEach((k, j) => room.qs[k].ans[p.id] = clip((d || [])[j], 60) || '...'); return true; },
  vote(room) {
    const matches = room.qs.map(q => ({ prompt: q.prompt, items: q.a.map(id => ({ text: q.ans[id] || '(no answer)', authors: [id] })) }));
    duels(room, matches, room.round, () => board(room, false, () => this.round(room)));
  }
};

// Shirt Showdown: slogans + drawings -> shirts -> vote
G.tko = {
  min: 3,
  start(room) {
    room.stage = 'slogan'; room.slogans = []; room.draws = [];
    const ps = shuffle(TKO), t = {};
    room.players.forEach((p, i) => t[p.id] = [ps[(2 * i) % ps.length], ps[(2 * i + 1) % ps.length]]);
    setPhase(room, {
      accept: 'submit', secs: 70,
      hv: { screen: 'wait', title: 'Write killer T-shirt slogans!', sub: 'Two prompts each, on your phone' },
      pv: p => ({ kind: 'texts', max: 40, tasks: t[p.id].map(prompt => ({ prompt })) }),
      cb: () => this.draw(room)
    });
  },
  draw(room) {
    room.stage = 'draw'; const hs = shuffle(HINTS);
    setPhase(room, {
      accept: 'submit', secs: 75,
      hv: { screen: 'wait', title: 'Draw something awesome!', sub: 'Quick sketch time' },
      pv: p => ({ kind: 'draw', hint: hs[room.players.indexOf(p) % hs.length] }),
      cb: () => this.design(room)
    });
  },
  design(room) {
    room.stage = 'design';
    const fb = ['I ♥ NOTHING', 'TRUST ME', 'NAP CHAMPION', 'NO REFUNDS'];
    while (room.slogans.length < room.players.length * 2) room.slogans.push({ text: rnd(fb), by: null });
    while (room.draws.length < 4) room.draws.push({ img: null, by: null });
    room.opts = {}; room.shirts = {};
    room.players.forEach(p => room.opts[p.id] = {
      s: shuffle(room.slogans.filter(x => x.by !== p.id)).slice(0, 2),
      d: shuffle(room.draws.filter(x => x.by !== p.id)).slice(0, 2)
    });
    setPhase(room, {
      accept: 'submit', secs: 60,
      hv: { screen: 'wait', title: 'Design your shirt!', sub: "Mix someone else's slogan and art" },
      pv: p => { const o = room.opts[p.id]; return { kind: 'design', slogans: o.s.map(x => x.text), imgs: o.d.map(x => x.img), colors: COLORS }; },
      cb: () => this.vote(room)
    });
  },
  submit(room, p, d) {
    if (room.stage === 'slogan') { (d || []).slice(0, 2).forEach(t => { t = clip(t, 40); if (t) room.slogans.push({ text: t, by: p.id }); }); return true; }
    if (room.stage === 'draw') {
      if (typeof d === 'string' && d.startsWith('data:image/png;base64,') && d.length < 300000) room.draws.push({ img: d, by: p.id });
      return true;
    }
    const o = room.opts[p.id]; d = d || {};
    const s = o.s[+d.s] || o.s[0], dr = o.d[+d.d] || o.d[0];
    room.shirts[p.id] = { text: s.text, img: dr.img, color: COLORS[+d.c] || COLORS[0], authors: [p.id, s.by, dr.by].filter(Boolean) };
    return true;
  },
  vote(room) {
    const sh = shuffle(room.players.map(p => room.shirts[p.id] || { text: '(blank shirt)', img: null, color: COLORS[5], authors: [p.id] }));
    duels(room, pairUp(sh, 'Which shirt wins?'), 1, () => board(room, true));
  }
};

// Job Jam: build interview answers out of other players' words
G.job = {
  min: 3,
  start(room) {
    room.stage = 'write'; room.phr = []; room.jr = 0; room.jobs = shuffle(JOBS);
    const ps = shuffle(JQ), t = {};
    room.players.forEach((p, i) => t[p.id] = [0, 1, 2].map(k => ps[(3 * i + k) % ps.length]));
    setPhase(room, {
      accept: 'submit', secs: 70,
      hv: { screen: 'wait', title: 'Fill your word bank!', sub: 'Short answers. Others will use them against you.' },
      pv: p => ({ kind: 'texts', max: 30, tasks: t[p.id].map(prompt => ({ prompt })) }),
      cb: () => this.compose(room)
    });
  },
  compose(room) {
    if (++room.jr > 2) return board(room, true);
    const j = room.jobs[room.jr - 1]; room.cur = j; room.stage = 'compose'; room.chips = {}; room.resp = {};
    const pad = ['a spatula', 'my cousin', 'banana', 'Tuesday', 'jazz hands', 'a tiny hat', 'free parking'];
    room.players.forEach(p => {
      const o = shuffle(room.phr.filter(x => x.by !== p.id)).slice(0, 7);
      while (o.length < 7) o.push({ text: rnd(pad), by: null });
      room.chips[p.id] = shuffle([...o, ...shuffle(FILL).slice(0, 6).map(text => ({ text, by: null }))]);
    });
    setPhase(room, {
      accept: 'submit', secs: 80,
      hv: { screen: 'wait', title: `Job interview: ${j.job}`, sub: j.q },
      pv: p => ({ kind: 'compose', job: j.job, q: j.q, chips: room.chips[p.id].map(c => c.text) }),
      cb: () => this.vote(room)
    });
  },
  submit(room, p, d) {
    if (room.stage === 'write') { (d || []).slice(0, 3).forEach(t => { t = clip(t, 30); if (t) room.phr.push({ text: t, by: p.id }); }); return true; }
    const ch = room.chips[p.id];
    const ix = [...new Set((Array.isArray(d) ? d : []).map(Number))].filter(i => ch[i]).slice(0, 13);
    room.resp[p.id] = { text: ix.map(i => ch[i].text).join(' ') || '…', authors: [p.id, ...ix.map(i => ch[i].by).filter(Boolean)] };
    return true;
  },
  vote(room) {
    const j = room.cur;
    const sh = shuffle(room.players.map(p => room.resp[p.id] || { text: '(froze up)', authors: [p.id] }));
    duels(room, pairUp(sh, `${j.job}: ${j.q}`), room.jr, () => board(room, false, () => this.compose(room)));
  }
};

// Fake Out: one player doesn't know the question
G.fake = {
  min: 3,
  start(room) { room.fr = 0; this.round(room); },
  round(room) {
    if (++room.fr > Math.min(3, room.players.length)) return board(room, true);
    const faker = rnd(room.players).id, q = rnd(FAKEQ);
    room.faker = faker; room.q = q; room.ans = {};
    setPhase(room, {
      accept: 'submit', secs: 25,
      hv: { screen: 'wait', title: `Round ${room.fr}: answer on your phone`, sub: 'One of you has NO idea what the question is…' },
      pv: p => p.id === faker ? { kind: 'rate', faker: true } : { kind: 'rate', q: q.q, lo: q.lo, hi: q.hi },
      cb: () => this.talk(room)
    });
  },
  submit(room, p, d) { room.ans[p.id] = Math.max(1, Math.min(5, Math.round(+d) || 3)); return true; },
  talk(room) {
    room.players.forEach(p => { if (!room.ans[p.id]) room.ans[p.id] = 3; });
    setPhase(room, {
      secs: 35,
      hv: { screen: 'answers', title: 'Who is faking? Discuss!', list: room.players.map(p => ({ name: p.name, val: room.ans[p.id] })) },
      cb: () => this.accuse(room)
    });
  },
  accuse(room) {
    room.acc = {};
    setPhase(room, {
      accept: 'accuse', secs: 25,
      hv: { screen: 'wait', title: 'Vote for the faker!', sub: 'Pick on your phone' },
      pv: p => ({ kind: 'accuse', players: room.players.filter(x => x.id !== p.id).map(x => ({ id: x.id, name: x.name })) }),
      cb: () => this.reveal(room)
    });
  },
  reveal(room) {
    const c = {}; Object.values(room.acc).forEach(id => c[id] = (c[id] || 0) + 1);
    const mx = Math.max(0, ...Object.values(c));
    const caught = (c[room.faker] || 0) > 0 && c[room.faker] === mx && Object.values(c).filter(n => n === mx).length === 1;
    if (caught) Object.entries(room.acc).forEach(([v, id]) => { if (id === room.faker) score(room, v, 500); });
    else score(room, room.faker, 1000);
    setPhase(room, {
      secs: 8,
      hv: { screen: 'wait', title: `${nm(room, room.faker)} was the faker!`, sub: `${caught ? 'Caught! ' : 'They got away! '}The question was: ${room.q.q}` },
      cb: () => board(room, false, () => this.round(room))
    });
  }
};

// ---------- sockets ----------
wss.on('connection', ws => {
  ws.alive = true; ws.on('pong', () => ws.alive = true);
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || m.t === 'ping') return;

    if (m.t === 'host') {
      let room = m.code && rooms[m.code];
      if (m.code && !room) return send(ws, { t: 'err', msg: 'That room expired', fatal: true });
      const fresh = !room;
      if (fresh) {
        room = { code: newCode(), players: [], tok: 0, done: new Set(), need: new Set(), hv: {}, pv: waitPv(''), game: null, last: Date.now() };
        rooms[room.code] = room; menu(room);
      }
      room.host = ws; ws.room = room; ws.isHost = true; room.last = Date.now();
      send(ws, { t: 'hosted', code: room.code });
      if (fresh && G[m.game]) pick(room, m.game); else push(room, false);
      return;
    }

    if (m.t === 'join') {
      const room = rooms[clip(m.code, 4).toUpperCase()];
      if (!room) return send(ws, { t: 'err', msg: 'Room not found', fatal: !!m.id });
      let p = m.id && room.players.find(x => x.id === m.id);
      if (!p) {
        const name = clip(m.name, 12);
        if (!name) return send(ws, { t: 'err', msg: 'Enter a name' });
        if (!['lobby', 'menu'].includes(room.hv.screen)) return send(ws, { t: 'err', msg: 'That game already started' });
        if (room.players.length >= 8) return send(ws, { t: 'err', msg: 'Room is full (8 max)' });
        if (room.players.some(x => x.name.toLowerCase() === name.toLowerCase())) return send(ws, { t: 'err', msg: 'Name already taken' });
        p = { id: uid(), name, score: 0, av: AVS.includes(m.av) ? m.av : '😀' }; room.players.push(p);
        room.need = new Set([...room.need, p.id]);
      }
      p.ws = ws; ws.room = room; ws.pid = p.id; room.last = Date.now();
      send(ws, { t: 'joined', id: p.id, code: room.code, name: p.name });
      pushP(room, p); push(room, false);
      return;
    }

    const room = ws.room; if (!room) return;
    room.last = Date.now();
    if (ws.isHost) {
      if (m.t === 'pick' && G[m.game] && room.hv.screen === 'menu') pick(room, m.game);
      else if (m.t === 'menu') menu(room);
      else if (m.t === 'start' && room.hv.screen === 'lobby') {
        if (room.players.length < G[room.game].min) return send(ws, { t: 'err', msg: `Need at least ${G[room.game].min} players` });
        G[room.game].start(room);
      }
      return;
    }
    const p = room.players.find(x => x.id === ws.pid); if (!p) return;
    if (!room.need.has(p.id) || room.done.has(p.id)) return;
    if (m.t === 'submit' && room.accept === 'submit') { if (G[room.game].submit(room, p, m.data)) mark(room, p); }
    else if (m.t === 'vote' && room.accept === 'vote' && (m.i === 0 || m.i === 1)) { room.votes[p.id] = m.i; mark(room, p); }
    else if (m.t === 'accuse' && room.accept === 'accuse' && m.id !== p.id && room.players.some(x => x.id === m.id)) { room.acc[p.id] = m.id; mark(room, p); }
  });
  ws.on('close', () => {
    const r = ws.room; if (!r) return;
    if (ws.isHost) { if (r.host === ws) r.host = null; }
    else { const p = r.players.find(x => x.id === ws.pid); if (p && p.ws === ws) { p.ws = null; push(r, false); } }
  });
});

setInterval(() => wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 25000);
setInterval(() => { for (const c in rooms) if (Date.now() - rooms[c].last > 3 * 3600e3) delete rooms[c]; }, 600e3);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('PartyBox listening on ' + PORT));
