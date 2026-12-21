const express = require('express'), http = require('http'), path = require('path');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');

const app = express();
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://party-box-8su8.onrender.com';
app.get('/', (_, r) => r.sendFile(path.join(__dirname, 'index.html')));
app.get('/health', (_, r) => r.send('ok'));
app.get('/qr.png', (req, res, next) => {
  const code = String(req.query.code || '').toUpperCase();
  if (!/^[A-Z]{4}$/.test(code)) return res.status(400).send('Invalid room code');
  const joinUrl = new URL('/', PUBLIC_URL);
  joinUrl.searchParams.set('code', code);
  QRCode.toBuffer(joinUrl.toString(), { type: 'png', width: 240, margin: 2, errorCorrectionLevel: 'M' })
    .then(buffer => res.type('png').send(buffer))
    .catch(next);
});
const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 1e6 });
const rooms = {};

// ---------- helpers ----------
const rnd = a => a[Math.floor(Math.random() * a.length)];
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const clip = (s, n) => String(s ?? '').replace(/[<>]/g, '').trim().slice(0, n);
const normalizeText = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const uniqueTexts = values => [...new Map(values.map(text => [normalizeText(text), String(text).trim()]).filter(([key]) => key)).values()];
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const uid = () => Math.random().toString(36).slice(2, 10);
const take = (room, key, pool, count) => {
  if (!room.decks[key]?.length) room.decks[key] = shuffle(pool);
  return room.decks[key].splice(0, count);
};
const newCode = () => { let c; do c = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.random() * 24 | 0]).join(''); while (rooms[c]); return c; };
const nm = (room, id) => (room.players.find(p => p.id === id) || {}).name || '?';
const score = (room, id, n) => { const p = room.players.find(x => x.id === id); if (p) p.score += n; };
const AVS = ['😀','😎','🤠','🦄','🐸','🐙','🦊','🤖','👻','🐼','🔥','🍕','😃','😄','😁','😆','😅','😂','🙂','🙃','😉','😊','🥰','🤩','🥳','🤓','🥸','🧐','😇','😈','🤡','👹','👺','💀','☠️','👽','👾','🎃','🧙','🧛','🧟','🧚','🧜','🥷','🦸','🐶','🐱','🐭','🐹','🐰','🦁','🐯','🐻','🐨','🐵','🐧','🦉','🦋','🐢','🐬','🦈','🦖','🦕','🐝','🐞','🐴','🐮','🐷','🐔','🦆','🦜','🐲','🐺','🐘','🦒','🦓','🦛','🦏','🦩','🦔','🦦','🦥','🦧','🦨','🦡','🐠','🐳','🦭','🪼','🦀','🦞','🐊','🦎','🐌','🍉','🍓','🍒','🍍','🥑','🌮','🍟','🍩','🍪','🍰','🍿','🍔','🍦','🥨','🍄','🌈','⭐','🌙','⚽','🏀','🎸','🎤','🚀','🛸','💎','👑','🧸','🧠','🪄','🔮','🎲','🎯','🛹','🚂','🌻','🌵'].filter(a=>!["🥰","🤩","🥳","🥸","🧚","🧜","🥷","🦸","🦩","🦔","🦦","🦥","🦧","🦨","🦡","🪼","🧸","🧠","🪄","🛹"].includes(a));
const waitPv = msg => () => ({ kind: 'wait', msg });

// ---------- room core ----------
function push(room, all = true) {
  const pub = room.players.map(p => ({
    id: p.id, name: p.name, score: p.score, on: !!p.ws, av: p.av,
    done: room.need.has(p.id) && room.done.has(p.id),
    ...(room.game === 'trivia' ? { clues: p.storyClues || 0, streak: p.storyStreak || 0, money: p.triviaMoney || 0, atRisk: !!p.triviaAtRisk, alive: p.triviaAlive !== false } : {})
  }));
  send(room.host, { t: 'view', role: 'host', code: room.code, game: room.game, deadline: room.deadline, players: pub, ...room.hv });
  if (all) room.players.forEach(p => pushP(room, p));
}
function pushP(room, p) {
  send(p.ws, {
    t: 'view', role: 'player', code: room.code, game: room.game,
    me: {
      id: p.id, name: p.name, score: p.score, av: p.av,
      ...(room.game === 'trivia' ? { clues: p.storyClues || 0, streak: p.storyStreak || 0, money: p.triviaMoney || 0, atRisk: !!p.triviaAtRisk, alive: p.triviaAlive !== false } : {})
    },
    deadline: room.deadline, submitted: room.done.has(p.id), ...room.pv(p)
  });
}
function fire(room) { clearTimeout(room.timer); const cb = room.cb; room.cb = null; room.completing = false; if (cb) cb(); }
function setPhase(room, o) {
  clearTimeout(room.timer);
  const tok = ++room.tok;
  room.hv = o.hv || {};
  room.pv = o.pv || waitPv('Look at the big screen!');
  room.done = new Set();
  room.accept = o.accept || null;
  room.need = o.need || new Set(room.players.map(p => p.id));
  room.cb = o.cb || null;
  room.deadline = o.secs > 0 ? Date.now() + o.secs * 1000 : null;
  room.completing = false;
  push(room, true);
  if (o.secs > 0) {
    room.timer = setTimeout(() => {
      if (room.tok === tok && !room.completing) {
        room.completing = true;
        fire(room);
      }
    }, o.secs * 1000);
  }
}
function mark(room, p) {
  room.done.add(p.id);
  if (room.game === 'trivia' && room.hv.screen === 'trivia-question') room.hv.players = G.trivia.roster(room);
  push(room, false);
  if (!room.completing && [...room.need].every(id => room.done.has(id))) {
    room.completing = true;
    fire(room);
  }
}
function removePlayer(room, p) {
  const i = room.players.indexOf(p);
  if (i < 0) return;
  room.players.splice(i, 1);
  room.mafia?.alive.delete(p.id);
  room.need.delete(p.id);
  room.done.delete(p.id);
  if (p.ws) p.ws.room = null;
  push(room, true);
  if (!room.completing && room.accept && [...room.need].every(id => room.done.has(id))) {
    room.completing = true;
    fire(room);
  }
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
  const clean = x => ({ text: x.text, img: x.img, color: x.color, entryAuthors: x.entryAuthors, sloganBy: x.sloganBy, artBy: x.artBy });
  const show = () => {
    if (i >= matches.length) return next();
    const m = matches[i], au = new Set(m.items.flatMap(x => x.entryAuthors || x.authors));
    room.votes = {};
    setPhase(room, {
      accept: 'vote', secs: 30,
      need: new Set(room.players.filter(p => !au.has(p.id)).map(p => p.id)),
      hv: { screen: 'duel', prompt: m.prompt, picture: m.picture, items: m.items.map(clean), n: i + 1, of: matches.length },
      pv: p => au.has(p.id)
        ? { kind: 'wait', msg: m.prompt === 'Which shirt wins?' ? 'Your combined shirt is up! Sit tight 😎' : 'Your entry is up! Sit tight 😎' }
        : { kind: 'choose', prompt: m.prompt, choices: m.items.map(clean) },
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
      hv: { screen: 'duel', reveal: true, prompt: m.prompt, picture: m.picture, n: i + 1, of: matches.length,
        items: m.items.map((x, k) => {
          let by = [...new Set(x.authors)].map(a => nm(room, a)).join(' + ');
          if (x.entryAuthors && x.sloganBy && x.artBy) {
            by = `Combined by ${[...new Set(x.entryAuthors)].map(a => nm(room, a)).join(' + ')} · Slogan: ${nm(room, x.sloganBy)} · Art: ${nm(room, x.artBy)}`;
          }
          return { ...clean(x), votes: c[k], win: tot > 0 && c[k] === mx, by };
        }) },
      cb: () => { i++; show(); }
    });
  };
  show();
}
const pairUp = (arr, prompt) => { const m = []; for (let i = 0; i < arr.length; i += 2) m.push({ prompt, items: [arr[i], arr[i + 1] || arr[0]] }); return m; };

// ---------- content ----------
const QUIP = [
  "A rejected ice cream flavor", "The worst thing to yell at a wedding", "What your dog does when you leave", "A terrible name for a cruise ship", "The secret ingredient in cafeteria meatloaf", "A bad time to start laughing", "What aliens think phones are for", "The worst superpower to brag about", "A warning label for your best friend", "Something a wizard should never autocorrect", "The least scary monster ever", "A bad theme for a kids' party", "What the fridge says about you at night", "The worst advice from a fortune cookie", "A rejected holiday", "Something you should not bring to show and tell", "The real reason the Wi-Fi is down", "A terrible app idea", "What pigeons argue about", "The worst thing to find in your shoe",
  "The worst name for a pet goldfish", "Something you shouldn't say to a bank robber", "A terrible slogan for a dentist",
  "The real reason the dinosaurs left", "What the moon is secretly thinking", "A bad thing to hear from your GPS",
  "The worst superpower to have at a wedding", "A rejected flavor of ice cream", "What your cat does when you leave",
  "The most awkward thing to yell in a library", "A great name for a haunted bakery", "Something you'd regret putting on a résumé",
  "The worst time to get the hiccups", "A terrible theme for a birthday party", "What's really in the mystery meat",
  "An unexpected use for a traffic cone", "Worst advice from a fortune cookie", "Something a pirate would complain about",
  "A bad name for a baby", "The weirdest thing to find in your cereal", "A terrible excuse for being late",
  "The first thing a robot would buy with its paycheck", "A suspicious message from your refrigerator",
  "The worst title for a self-help book", "A terrible name for a luxury yacht", "What a haunted house charges for rent",
  "The least convincing alien disguise", "A bad phrase to whisper during a haircut", "The worst thing to find in your soup",
  "A terrible mascot for a bank", "The secret ingredient in a villain's lasagna", "A bad slogan for a sleep clinic",
  "What a duck says when it loses an argument", "A terrible invention for a zombie apocalypse",
  "The worst question to ask a fortune teller", "A suspiciously specific weather forecast",
  "The least impressive magic trick", "A terrible name for a coffee shop", "Something you'd never want etched on a trophy",
  "A bad pickup line from a vampire", "The worst way to announce a promotion", "A terrible theme for a wedding",
  "What your shoes would say after a long day", "A bad name for a superhero's sidekick", "The worst thing to yell at a parade",
  "A terrible job for a nervous surgeon", "The secret life of a mall mannequin", "A bad reason to call a plumber",
  "The least useful superpower", "A terrible slogan for a gym", "What a time traveler regrets buying",
  "A bad name for a pirate's parrot", "The worst advice from a fitness influencer", "A suspiciously cheerful evacuation notice",
  "The first rule of a terrible book club", "A bad thing to hear from your dentist", "The worst flavor for toothpaste",
  "A terrible name for a kitten", "Something a ghost would complain about", "A bad reason to visit a castle",
  "The least romantic Valentine's message", "A terrible name for a space mission", "What a wizard uses as a to-do list",
  "A bad slogan for an airport", "The worst thing to say at a talent show", "A terrible use for a trampoline",
  "A secret hobby of a bored king", "A bad title for a documentary about socks", "The worst welcome message at a haunted hotel",
  "What a submarine captain writes in the ship’s diary", "A terrible name for a breakfast-only restaurant", "The worst line on an airport announcement",
  "Something an overly dramatic umbrella would say", "A suspicious warning on a museum label", "The least helpful thing to hear in a haunted elevator",
  "A terrible catchphrase for a weather reporter", "What aliens put in their Earth souvenir shop", "A bad name for a delivery service",
  "The first rule of a secret society for introverts", "A terrible theme for a baby shower", "Something you'd never want to see in a telescope",
  "The worst instrument for an underwater orchestra", "A rejected slogan for a locksmith", "What a bored volcano writes in a complaint"
];

const QUIP_SAFETY = [
  { match: /name|title/i, answers: ['Sir Bubbles McTaxAudit', 'The Unreasonably Handsome Disaster', 'Gregory and the Many Regrets'] },
  { match: /slogan/i, answers: ['We tried our best. Results may vary.', 'Open late, close emotionally.', 'Probably better than doing it yourself.'] },
  { match: /excuse|reason/i, answers: ['A very convincing raccoon stole my calendar.', 'I got trapped in a conversation with a mirror.', 'My emergency backup plan needed a backup plan.'] },
  { match: /flavor|ingredient|meat|cereal|soup|toothpaste/i, answers: ['Suspiciously confident cinnamon.', 'Three kinds of cheese and one mystery.', 'Mostly sprinkles, technically.'] },
  { match: /theme/i, answers: ['Formal pajamas and a strict no-small-talk policy.', 'A very serious celebration of snacks.', 'Everyone dresses as their own awkward pause.'] },
  { match: /time/i, answers: ['During the quiet part of a library announcement.', 'Exactly when everyone says “cheese.”', 'At the most dramatic possible moment.'] },
  { match: /say|yell|hear|whisper|complain|thinking|message|quote|phrase|announce|ask|rule|welcome|advice/i, answers: ['“I have prepared absolutely no remarks.”', '“The tiny committee has reached a decision.”', '“Please remain calm; the snacks are in charge.”'] },
  { match: /superpower/i, answers: ['The power to make every meeting last exactly one minute longer.', 'Invisibility, but only when nobody is looking.', 'The ability to summon one mildly damp napkin.'] },
  { match: /magic trick/i, answers: ['Making a coin disappear, then forgetting where it went.', 'Pulling a smaller, more confused rabbit from a hat.', 'Turning applause into a very polite cough.'] },
  { match: /job for|nervous surgeon/i, answers: ['Professional tightrope tester during an earthquake.', 'Air-traffic controller for a flock of geese.', 'A tattoo artist who only draws straight lines.'] },
  { match: /secret life|hobby/i, answers: ['Practicing dramatic exits in an empty elevator.', 'Collecting tiny hats for garden gnomes.', 'Running an underground club for overly polite pigeons.'] },
  { match: /cat/i, answers: ['Hosting a tiny, highly judgmental staff meeting.', 'Rearranging the furniture by exactly one inch.', 'Practicing a dramatic entrance for when you return.'] },
  { match: /use|invention|thing|first|item|buy|find|secret|ingredient/i, answers: ['A tiny emergency hat for a very large problem.', 'A suspiciously confident garden gnome.', 'One mildly haunted traffic cone.'] },
  { match: /worst|terrible|bad|least|weird|strange|suspicious|unexpected/i, answers: ['A tiny committee of raccoons with clipboards.', 'An overly confident potato in a tiny hat.', 'A goose who clearly knows too much.'] }
];

function quipSafetyAnswer(q, id) {
  if (q.safeAnswers[id]) return q.safeAnswers[id];
  const prompt = q.prompt;
  const group = QUIP_SAFETY.find(x => x.match.test(prompt));
  const candidates = (group || QUIP_SAFETY[QUIP_SAFETY.length - 1]).answers;
  const used = new Set([...Object.values(q.safeAnswers), ...Object.values(q.ans)]);
  const available = candidates.filter(answer => !used.has(answer));
  const answer = rnd(available.length ? available : candidates);
  const unique = used.has(answer) ? `${answer} (${Object.keys(q.safeAnswers).length + 1})` : answer;
  q.safeAnswers[id] = unique;
  return unique;
}
const COLORS = ['#e63946', '#2a9d8f', '#f4a261', '#457b9d', '#9b5de5', '#333333'];
const TKO_MIN_ITEMS = 3, TKO_MAX_SLOGANS = 20, TKO_MAX_DRAWINGS = 20, TKO_MAX_DRAW_BYTES = 800000;
const JQ = [
  "The strangest thing in your fridge", "A sound you hate", "Your villain origin story", "Something you'd yell on a roller coaster", "A food you'd fight for", "A bad nickname", "Your secret talent", "Something found under a couch", "A terrible vacation spot", "What you do when the power goes out",
  "A weird skill you have", "Something you'd find in a haunted attic", "A very specific fear", "What you say when you stub your toe",
  "Your signature dance move", "A cheese-based superhero name", "An unusual hobby", "Something you'd never lend a friend",
  "A smell you'd tolerate", "Your last meal, but fancier", "A talent that would impress a pigeon", "A terrible nickname for a boss",
  "Something you can confidently do badly", "A secret weapon for a food fight", "A word you use too often",
  "A suspicious item in your backpack", "A terrible place to hide a sandwich", "The strangest thing you've ever paid for",
  "A phrase that sounds important but isn't", "A skill you learned from a cartoon", "A snack that deserves a medal",
  "Something you'd bring to a desert island", "A very specific superstition", "A fake fact about your childhood",
  "A ridiculous household rule", "A smell you secretly enjoy", "A terrible name for a band",
  "A thing you would never do for a million dollars", "A food you would eat in a costume", "A strange thing to keep in a glove box",
  "A quote you'd put on your tombstone", "A terrible reason to get a tattoo", "A hobby for a bored villain",
  "Something you would hide from a detective", "A phrase to use when making an entrance", "A questionable life hack",
  "A smell you'd rather not explain", "A strange talent for a job interview", "A food that should never be microwaved",
  "A thing you'd do if nobody was watching", "A ridiculous excuse for missing a meeting", "A secret talent of your left shoe",
  "A word that should be in the dictionary", "A strange item to take to a picnic", "A questionable fashion choice",
  "A very specific dream job", "A phrase you'd use to calm a dragon", "A terrible name for a pet rock",
  "Something you'd ask a genie for", "A silly thing to celebrate", "A phrase you'd use in a courtroom",
  "A strange thing to put in a sandwich", "A skill that only works at midnight", "A suspiciously useful party trick",
  "A terrible motto for a team", "A thing you'd keep in a secret drawer", "A strange answer to a simple question",
  "A bad idea for a vacation", "A food that deserves its own holiday", "A ridiculous way to introduce yourself",
  "A phrase you'd say to a ghost", "A strange thing to collect", "A talent you'd advertise on a billboard",
  "A questionable use for a rubber duck", "A strange noise from inside the wall", "A phrase you'd text a time traveler",
  "An award you'd definitely lose", "A skill for surviving a boring meeting", "A terrible name for an energy drink",
  "Something you'd find in a wizard's junk drawer", "A suspicious invitation to a party", "A hobby that needs a permit",
  "A fake fact about your neighbor", "The worst item to bring on a first date", "A question you'd ask a talking mirror",
  "A snack with a complicated backstory", "A rule for a very small kingdom", "A very bad use for bubble wrap"
];
const JOBS = [
{ job: "Lifeguard", q: "What do you do if a shark asks to swim?" }, { job: "Dog Walker", q: "How would you handle twelve dogs and one squirrel?" }, { job: "Wizard", q: "Tell us about a spell that went wrong." }, { job: "Pizza Driver", q: "What makes you fast?" }, { job: "Zookeeper", q: "A penguin escaped. What now?" }, { job: "Dentist", q: "How do you calm a nervous patient?" }, { job: "Superhero Sidekick", q: "Why are you leaving your last hero?" }, { job: "Librarian", q: "How do you keep things quiet?" },
  { job: "Astronaut", q: "Why should we hire you for this mission?" }, { job: "Kindergarten Teacher", q: "How do you handle a classroom emergency?" },
  { job: "Bank Teller", q: "What's your biggest weakness?" }, { job: "Fancy Restaurant Chef", q: "Describe your cooking philosophy." },
  { job: "Museum Night Guard", q: "What would you do if a statue moved?" }, { job: "Wedding DJ", q: "What's your proudest moment?" },
  { job: "Dragon Dentist", q: "How do you handle a difficult patient?" }, { job: "Time Traveler", q: "Why should we trust you with the timeline?" },
  { job: "Pet Psychic", q: "How do you communicate with animals?" }, { job: "Theme Park Inspector", q: "What is your safety philosophy?" },
  { job: "Supervillain Assistant", q: "How do you handle a dramatic boss?" }, { job: "Ghost Tour Guide", q: "How do you keep guests calm?" },
  { job: "Professional Nap Tester", q: "What makes you qualified for this role?" }, { job: "Alien Ambassador", q: "How will you represent Earth?" },
  { job: "Robot Therapist", q: "How do you help a machine with feelings?" }, { job: "Professional Gamer", q: "How do you handle a losing streak?" },
  { job: "Submarine Baker", q: "How do you keep your dough from sinking?" }, { job: "Celebrity Bodyguard", q: "How do you handle a strange fan?" },
  { job: "Wizard HR Manager", q: "How do you resolve magical workplace conflicts?" }, { job: "Lighthouse Keeper", q: "How do you stay alert overnight?" },
  { job: "Emergency Clown", q: "How do you respond to a serious situation?" }, { job: "Space Pirate Captain", q: "What is your leadership style?" },
  { job: "Museum Snack Seller", q: "How do you handle a difficult customer?" }, { job: "Dinosaur Veterinarian", q: "What is your most unusual skill?" },
  { job: "Cloud Weatherman", q: "How do you improve a disappointing forecast?" }, { job: "Underwater Librarian", q: "How do you organize books that keep floating away?" },
  { job: "Knight’s Social Media Manager", q: "How would you handle a dragon PR crisis?" }, { job: "Moon Hotel Concierge", q: "How do you welcome guests with no luggage?" },
  { job: "Mermaid Translator", q: "How do you communicate across oceans?" }, { job: "Professional Fortune Cookie Writer", q: "What makes a prediction memorable?" },
  { job: "Zombie Park Ranger", q: "How do you keep hikers safe after dark?" }, { job: "Giant’s Personal Shopper", q: "How do you find something in human-sized stores?" }
];
const FILL = ["I", "my", "and", "the", "with", "is", "a", "because", "you", "will", "but", "very", "to", "of"];
const FAKEQ = [
{ q: "How messy is your room?", lo: "Spotless", hi: "Disaster zone" }, { q: "How much do you like mornings?", lo: "Hate them", hi: "Love them" }, { q: "How good a dancer are you?", lo: "Two left feet", hi: "Pro" }, { q: "How brave are you in the dark?", lo: "Hiding", hi: "Fearless" }, { q: "How picky an eater are you?", lo: "Eat anything", hi: "Very picky" }, { q: "How competitive are you?", lo: "Chill", hi: "Must win" }, { q: "How good are you at keeping secrets?", lo: "Terrible", hi: "Vault" }, { q: "How much do you love roller coasters?", lo: "No way", hi: "Again!" },
  { q: "How much do you enjoy pineapple on pizza?", lo: "Disgusting", hi: "Love it" }, { q: "How scared are you of spiders?", lo: "Not at all", hi: "Terrified" },
  { q: "How good are you at karaoke?", lo: "Awful", hi: "Superstar" }, { q: "How early do you wake up on weekends?", lo: "Noon or later", hi: "Crack of dawn" },
  { q: "How much do you trust self-checkout machines?", lo: "Never", hi: "Fully" }, { q: "How many snacks could you eat right now?", lo: "None", hi: "All of them" },
  { q: "How good is your sense of direction?", lo: "Always lost", hi: "Human compass" }, { q: "How messy is your room?", lo: "Spotless", hi: "Disaster zone" },
  { q: "How likely are you to dance when nobody is watching?", lo: "Never", hi: "Full routine" }, { q: "How comfortable are you talking to plants?", lo: "Awkward", hi: "Best friends" },
  { q: "How often do you check the fridge for new snacks?", lo: "Never", hi: "Every five minutes" }, { q: "How good are you at keeping secrets?", lo: "Terrible", hi: "Vault" },
  { q: "How much do you enjoy awkward silences?", lo: "Hate them", hi: "Love them" }, { q: "How likely are you to believe a weird conspiracy?", lo: "Never", hi: "Obviously" },
  { q: "How fast would you run from a goose?", lo: "Walk away", hi: "Olympic speed" }, { q: "How good are you at pretending to understand?", lo: "No chance", hi: "Academy award" },
  { q: "How much do you enjoy long meetings?", lo: "Painful", hi: "Can't get enough" }, { q: "How confident are you in your cooking?", lo: "Takeout", hi: "Master chef" },
  { q: "How often do you talk to yourself?", lo: "Never", hi: "Constantly" }, { q: "How likely are you to buy a ridiculous hat?", lo: "Never", hi: "Immediately" },
  { q: "How good are you at naming pets?", lo: "No idea", hi: "Perfect names" }, { q: "How much do you enjoy surprise parties?", lo: "No thanks", hi: "Best thing ever" },
  { q: "How brave are you around a haunted house?", lo: "Run away", hi: "Lead the tour" }, { q: "How likely are you to laugh at a bad joke?", lo: "Never", hi: "Uncontrollable" },
  { q: "How well do you handle being late?", lo: "Panic", hi: "Totally chill" }, { q: "How much do you enjoy assembling furniture?", lo: "Hate it", hi: "Love it" },
  { q: "How good are you at parallel parking?", lo: "Impossible", hi: "Effortless" }, { q: "How likely are you to start a food fight?", lo: "Never", hi: "Already planning it" },
  { q: "How comfortable are you on a roller coaster?", lo: "Terrified", hi: "Ride again" }, { q: "How much do you enjoy doing chores?", lo: "Nope", hi: "My favorite" },
  { q: "How good are you at telling stories?", lo: "Confusing", hi: "Mesmerizing" }, { q: "How likely are you to challenge a stranger to a duel?", lo: "Never", hi: "Right now" },
  { q: "How likely are you to trust a vending machine?", lo: "Not at all", hi: "With my life" },
  { q: "How comfortable are you giving a speech in costume?", lo: "Hide me", hi: "Spotlight ready" },
  { q: "How often do you rewatch your favorite show?", lo: "Once", hi: "Every week" },
  { q: "How good are you at returning carts?", lo: "Always leave them", hi: "Cart hero" },
  { q: "How excited would you be to find a secret room?", lo: "Suspicious", hi: "Immediate exploration" },
  { q: "How likely are you to name a household object?", lo: "Never", hi: "They all have names" },
  { q: "How calm are you around a small flying insect?", lo: "Terrified", hi: "Let it land" },
  { q: "How confident are you in assembling a tent?", lo: "Sleep indoors", hi: "Camp master" }
];

const CATEGORIES = [
  "Things that are sticky", "Excuses for being late", "Things you'd find at a beach", "Bad pizza toppings", "Things a cat would knock over", "Animals that would be rude", "Things that make noise at night", "Items in a wizard's backpack", "Names for a tiny dog", "Things you shouldn't microwave", "Reasons to leave a party", "Things that are always cold", "Worst gifts to receive", "Things in a clown's car", "Jobs a shark could not do", "Snacks for a movie night", "Things that smell weird", "Things you lose often", "Rejected crayon colors", "Things to yell in a library",
  'Things found in a junk drawer', 'Bad names for a superhero', 'Foods that would be terrible in a smoothie',
  'Reasons a hotel guest is complaining', 'Things a pirate would put on a résumé', 'Movies that should not have sequels',
  'Unusual uses for a traffic cone', 'Animals that would be bad coworkers', 'Bad themes for a birthday party',
  'Things to never say during a job interview', 'Names for an extremely unhelpful robot', 'Items in a wizard’s emergency kit',
  'Sounds that mean trouble', 'Terrible inventions', 'Places to hide from responsibilities'
];

const SECRET_IDENTITIES = [
  ['Shark', 'Whale'], ['Coffee', 'Tea'], ['Castle', 'Palace'], ['Skateboard', 'Scooter'], ['Wizard', 'Witch'], ['Burger', 'Sandwich'], ['Moon', 'Sun'], ['Zombie', 'Vampire'], ['Sofa', 'Bed'], ['Snow', 'Rain'], ['Robot', 'Alien'], ['Camping', 'Picnic'],
  ['Beach', 'Pool'], ['Cat', 'Dog'], ['Doctor', 'Vet'], ['Pizza', 'Taco'], ['Pirate', 'Ninja'],
  ['Guitar', 'Ukulele'], ['Movie', 'Play'], ['Train', 'Bus'], ['Cake', 'Pie'], ['Library', 'Bookstore']
];

const captionSvg = (title, scene) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="520" viewBox="0 0 900 520">
  <rect width="900" height="520" fill="#d7eef7"/><rect y="390" width="900" height="130" fill="#88b86a"/>
  <text x="450" y="70" text-anchor="middle" font-family="Arial" font-size="34" font-weight="700" fill="#17233a">${title}</text>
  ${scene}</svg>`
);
const CAPTION_PICS = [
  '🦖:🛒',
  '🐱:👑',
  '🐧:💼',
  '🐶:🛹',
  '🦈:🦷',
  '👽:🌮',
  '🐔:🚀',
  '🧙:📱',
  '🐘:🩰',
  '🦆:🕵️',
  '🤖:🎂',
  '🐸:🎤',
  '🦙:🕶️',
  '👻:🧹',
  '🐻:🛁',
  '🐙:🥁'
].map(pair => { const [a, b] = pair.split(':'); return captionSvg('', `<circle cx="450" cy="250" r="200" fill="#fff" opacity=".6"/><text x="370" y="350" text-anchor="middle" font-size="230">${a}</text><text x="610" y="390" text-anchor="middle" font-size="150">${b}</text>`); });
const WITSQ = [
{ q: "How many legs does a spider have?", answer: 8 }, { q: "How many minutes are in a day?", answer: 1440 }, { q: "How many keys does a standard piano have?", answer: 88 }, { q: "How many bones does an adult human have?", answer: 206 }, { q: "How many cards are in a standard deck?", answer: 52 }, { q: "How many players does a soccer team have on the field?", answer: 11 }, { q: "How many days are in a leap year?", answer: 366 }, { q: "How many stripes are on the US flag?", answer: 13 },
  { q: "How many hearts does an octopus have?", answer: 3 },
  { q: "How many sides does a hexagon have?", answer: 6 },
  { q: "How many keys are on a standard piano?", answer: 88 },
  { q: "How many minutes are in one day?", answer: 1440 },
  { q: "How many players are on the field for one soccer team?", answer: 11 },
  { q: "How many bones are in an adult human body?", answer: 206 },
  { q: "How many stripes are on the flag of the United States?", answer: 13 },
  { q: "How many squares are on a chessboard?", answer: 64 },
  { q: "How many letters are in the English alphabet?", answer: 26 },
  { q: "How many legs does a lobster have?", answer: 10 },
  { q: "How many times does a hummingbird's heart beat per minute at rest, approximately?", answer: 500 },
  { q: "How many floors does the Empire State Building have?", answer: 102 },
  { q: "How many teeth does a typical adult human have, including wisdom teeth?", answer: 32 },
  { q: "How many days does it take Earth to orbit the Sun, approximately?", answer: 365 },
  { q: "How many pieces does each player start with in a chess game?", answer: 16 },
  { q: "How many strings does a standard guitar have?", answer: 6 },
  { q: "How many cards are in a standard deck, without jokers?", answer: 52 },
  { q: "How many people have walked on the Moon?", answer: 12 },
  { q: "How many provinces and territories does Canada have in total?", answer: 13 },
  { q: "How many dots are on a pair of standard six-sided dice, total?", answer: 42 },
  { q: "How many time zones does Russia span?", answer: 11 },
  { q: "How many planets in our solar system have rings, including faint rings?", answer: 4 },
  { q: "How many symphonies did Mozart compose, commonly including the earliest scholarship numbering?", answer: 41 },
  { q: "How many years are in a millennium?", answer: 1000 },
  { q: "How many chambers does a typical human heart have?", answer: 4 },
  { q: "How many players start on a baseball field for one team?", answer: 9 },
  { q: "How many minutes are in a marathon's 26.2 miles at exactly 6 minutes per mile?", answer: 157 }
];
const TRIVIA_QUESTIONS = [
  { category: 'Animal Antics', question: 'What is a group of crows called?', choices: ['A murder', 'A pack', 'A school', 'A herd'], answer: 'A murder' },
  { category: 'Places', question: 'Which is the largest ocean?', choices: ['Pacific', 'Atlantic', 'Indian', 'Arctic'], answer: 'Pacific' },
  { category: 'Food & Drink', question: 'What is guacamole mainly made from?', choices: ['Avocado', 'Peas', 'Cucumber', 'Lime'], answer: 'Avocado' },
  { category: 'Wild Facts', question: 'Which planet has the most famous rings?', choices: ['Saturn', 'Mars', 'Venus', 'Mercury'], answer: 'Saturn' },
  { category: 'Music & Sports', question: 'How many strings does a standard guitar have?', choices: ['Six', 'Four', 'Five', 'Eight'], answer: 'Six' },
  { category: 'Games & Cartoons', question: 'What color is Sonic the Hedgehog?', choices: ['Blue', 'Red', 'Green', 'Yellow'], answer: 'Blue' },
  { category: 'Games & Cartoons', question: 'Which Resident Evil protagonist is the brother of Albert Wesker in the series’ lore?', choices: ['Alex Wesker', 'No canonical sibling', 'Jack Baker', 'Sergei Vladimir'], answer: 'No canonical sibling' },
  { category: 'Games & Cartoons', question: 'Which Minecraft creature sneaks up and explodes?', choices: ['Creeper', 'Slime', 'Enderman', 'Villager'], answer: 'Creeper' },
  { category: 'Games & Cartoons', question: 'Which Final Fantasy VII materia summons the Bahamut variant named Bahamut ZERO?', choices: ['Neo Bahamut', 'Bahamut materia', 'Chocobo & Mog', 'Kujata'], answer: 'Neo Bahamut' },
  { category: 'Games & Cartoons', question: 'In Mario Kart, which yellow item can make a racer spin?', choices: ['Banana peel', 'Starfish', 'Lemon slice', 'Rubber duck'], answer: 'Banana peel' },
  { category: 'Games & Cartoons', question: 'What shape best describes Pac-Man?', choices: ['A yellow circle with a wedge missing', 'A green square', 'A red triangle', 'A blue star'], answer: 'A yellow circle with a wedge missing' },
  { category: 'Games & Cartoons', question: 'How many sides does a standard 20-sided gaming die have?', choices: ['12', '16', '20', '24'], answer: '20' },
  { category: 'Food & Drink', question: 'Which Japanese fermentation process leaves katsuobushi especially dry and mold-cured?', choices: ['Shinkansen aging', 'Karebushi', 'Tsukemono', 'Nukazuke'], answer: 'Karebushi' },
  { category: 'Food & Drink', question: 'The chewy pearls in classic bubble tea are usually made from…', choices: ['Tapioca', 'Popcorn', 'Oats', 'Coconut'], answer: 'Tapioca' },
  { category: 'Food & Drink', question: '“Gelato” is the Italian word for what?', choices: ['Ice cream', 'Pancake', 'Cheese', 'Bread'], answer: 'Ice cream' },
  { category: 'Food & Drink', question: 'Which spice often gives curry its golden-yellow color?', choices: ['Turmeric', 'Peppercorn', 'Mint', 'Cinnamon'], answer: 'Turmeric' },
  { category: 'Food & Drink', question: 'What nut is the main ingredient in marzipan?', choices: ['Almond', 'Peanut', 'Pistachio', 'Cashew'], answer: 'Almond' },
  { category: 'Food & Drink', question: 'Raisins are dried versions of which fruit?', choices: ['Grapes', 'Cherries', 'Plums', 'Blueberries'], answer: 'Grapes' },
  { category: 'Animal Antics', question: 'Which animal is famous for leaving cube-shaped droppings?', choices: ['Wombat', 'Panda', 'Beaver', 'Meerkat'], answer: 'Wombat' },
  { category: 'Animal Antics', question: 'Which sea creature has three hearts?', choices: ['Octopus', 'Sea turtle', 'Dolphin', 'Starfish'], answer: 'Octopus' },
  { category: 'Animal Antics', question: 'Which bird can fly backward?', choices: ['Hummingbird', 'Penguin', 'Ostrich', 'Puffin'], answer: 'Hummingbird' },
  { category: 'Animal Antics', question: 'A flamboyance is a group of which birds?', choices: ['Flamingos', 'Penguins', 'Swans', 'Peacocks'], answer: 'Flamingos' },
  { category: 'Animal Antics', question: 'What is a baby goat called?', choices: ['Kid', 'Cub', 'Pup', 'Calf'], answer: 'Kid' },
  { category: 'Animal Antics', question: 'Which animal is nicknamed the “unicorn of the sea”?', choices: ['Narwhal', 'Manatee', 'Manta ray', 'Sea otter'], answer: 'Narwhal' },
  { category: 'Places', question: 'Which country is famously shaped like a boot?', choices: ['Italy', 'Portugal', 'Greece', 'Norway'], answer: 'Italy' },
  { category: 'Places', question: 'Which city is home to the Sydney Opera House?', choices: ['Sydney', 'Melbourne', 'Auckland', 'Perth'], answer: 'Sydney' },
  { category: 'Places', question: 'What is the capital of Australia?', choices: ['Canberra', 'Sydney', 'Melbourne', 'Brisbane'], answer: 'Canberra' },
  { category: 'Places', question: 'The ancient city of Petra is in which country?', choices: ['Jordan', 'Egypt', 'Greece', 'Lebanon'], answer: 'Jordan' },
  { category: 'Places', question: 'Which city is famous for canals and gondolas?', choices: ['Venice', 'Prague', 'Lisbon', 'Dublin'], answer: 'Venice' },
  { category: 'Places', question: 'What is the name of Japan’s currency?', choices: ['Yen', 'Won', 'Peso', 'Rupee'], answer: 'Yen' },
  { category: 'Movies & TV', question: 'In Blade Runner, which replicant is introduced as a unit being “hunted” in the opening police-file context?', choices: ['Roy Batty', 'Zhora', 'Pris', 'Leon'], answer: 'Roy Batty' },
  { category: 'Movies & TV', question: 'Which 1979 Ridley Scott film’s ship is the Nostromo?', choices: ['Alien', 'The Black Hole', 'Starcrash', 'Moonraker'], answer: 'Alien' },
  { category: 'Movies & TV', question: 'Which superhero is also known as the Dark Knight?', choices: ['Batman', 'Spider-Man', 'Superman', 'Aquaman'], answer: 'Batman' },
  { category: 'Movies & TV', question: 'Where does SpongeBob SquarePants live?', choices: ['In a pineapple under the sea', 'In a treehouse', 'On a pirate ship', 'In a city tower'], answer: 'In a pineapple under the sea' },
  { category: 'Movies & TV', question: 'Which filmmaker directed both “The French Dispatch” and “The Grand Budapest Hotel”?', choices: ['Wes Anderson', 'Noah Baumbach', 'Paul Thomas Anderson', 'Alexander Payne'], answer: 'Wes Anderson' },
  { category: 'Movies & TV', question: 'What is the name of the wizarding school in Harry Potter?', choices: ['Hogwarts', 'Narnia', 'Nevermore', 'Camelot'], answer: 'Hogwarts' },
  { category: 'Music & Sports', question: 'Which sport uses a shuttlecock?', choices: ['Badminton', 'Tennis', 'Squash', 'Volleyball'], answer: 'Badminton' },
  { category: 'Music & Sports', question: 'In bowling, what do you call knocking down all ten pins on your first roll?', choices: ['A strike', 'A spare', 'A split', 'A gutter ball'], answer: 'A strike' },
  { category: 'Music & Sports', question: 'Which instrument usually has black and white keys and foot pedals?', choices: ['Piano', 'Trumpet', 'Drum kit', 'Flute'], answer: 'Piano' },
  { category: 'Music & Sports', question: 'Which brass instrument is played with a sliding tube?', choices: ['Trombone', 'Trumpet', 'Tuba', 'French horn'], answer: 'Trombone' },
  { category: 'Music & Sports', question: 'In tennis, what does a score of “love” mean?', choices: ['Zero', 'A tie', 'A winning serve', 'Match point'], answer: 'Zero' },
  { category: 'Music & Sports', question: 'Which sport is played with a puck?', choices: ['Ice hockey', 'Basketball', 'Cricket', 'Rugby'], answer: 'Ice hockey' },
  { category: 'Everyday Mysteries', question: 'Despite their nickname, what color are most aircraft “black boxes”?', choices: ['Bright orange', 'Matte black', 'Silver', 'Navy blue'], answer: 'Bright orange' },
  { category: 'Everyday Mysteries', question: 'The original protocol nickname “BRB” became common because of which early 1990s IRC-era need?', choices: ['Temporary away-status shorthand', 'Billing response signaling', 'A radio Q-code', 'A Unix shell operator'], answer: 'Temporary away-status shorthand' },
  { category: 'Everyday Mysteries', question: 'What household item gets wetter as it dries something else?', choices: ['A towel', 'A hairbrush', 'A lamp', 'A pillow'], answer: 'A towel' },
  { category: 'Everyday Mysteries', question: 'What do you call a word that reads the same forward and backward?', choices: ['Palindrome', 'Nickname', 'Rhyme', 'Tongue twister'], answer: 'Palindrome' },
  { category: 'Everyday Mysteries', question: 'The tiny extra pocket on old jeans was originally made to hold what?', choices: ['A pocket watch', 'A sandwich', 'A marble', 'A compass'], answer: 'A pocket watch' },
  { category: 'Everyday Mysteries', question: 'What is a group of lions called?', choices: ['A pride', 'A parade', 'A committee', 'A band'], answer: 'A pride' },
  { category: 'Wild Facts', question: 'Which animal has fingerprints that look surprisingly similar to human ones?', choices: ['Koala', 'Giraffe', 'Penguin', 'Crocodile'], answer: 'Koala' },
  { category: 'Wild Facts', question: 'Which of these mammals lays eggs?', choices: ['Platypus', 'Otter', 'Koala', 'Sloth'], answer: 'Platypus' },
  { category: 'Wild Facts', question: 'What color is a polar bear’s skin beneath its fur?', choices: ['Black', 'Pink', 'White', 'Blue'], answer: 'Black' },
  { category: 'Wild Facts', question: 'Which animal is sometimes nicknamed the “sea cow”?', choices: ['Manatee', 'Sea lion', 'Walrus', 'Orca'], answer: 'Manatee' },
  { category: 'Wild Facts', question: 'What is the largest animal on Earth?', choices: ['Blue whale', 'African elephant', 'Giraffe', 'Whale shark'], answer: 'Blue whale' },
  { category: 'Wild Facts', question: 'What is a baby puffin sometimes called?', choices: ['Puffling', 'Chicklet', 'Pufflet', 'Flapper'], answer: 'Puffling' }
];
const STORY_SCENES = [
  {
    title: 'The Lantern Station',
    scene: 'A tiny train stops at a station that is missing from every map. A hand-drawn route glows faintly on the waiting-room wall.',
    success: 'The needle steadies, and a silver trail appears on the map.',
    detour: 'The map stays blank, but the station keeper remembers an old trail through the woods.'
  },
  {
    title: 'The Shifting Bridge',
    scene: 'The trail ends at a bridge whose stones rearrange themselves whenever the travelers look away.',
    success: 'Three bright stones lock into place, making a safe crossing.',
    detour: 'The bridge rearranges itself into a gentle zigzag and carries everyone across.'
  },
  {
    title: 'The River of Pages',
    scene: 'On the far bank, a paper boat waits beside a floating library. The river carries pages downstream like little sails.',
    success: 'The sail fills, and the boat glides straight to the library doors.',
    detour: 'The boat drifts downstream, where a friendly ferryperson points out the library.'
  },
  {
    title: 'The Floating Library',
    scene: 'Books orbit a glass observatory, and a tiny brass bell rings each time someone discovers a hidden shelf.',
    success: 'Through the telescope, the group spots a constellation shaped like a key.',
    detour: 'A librarian finds the same key sketched in the margin of an old atlas.'
  },
  {
    title: 'The Cloud Garden',
    scene: 'A winding staircase leads to a garden above the clouds, full of oversized flowers and sleepy blue birds.',
    success: 'The droplets gather into a path of stepping-stone clouds.',
    detour: 'A cloud gardener lends the group a kite and guides them around the mist.'
  },
  {
    title: 'The Homeward Lighthouse',
    scene: 'At the edge of the sky, a lighthouse shines across the clouds. Its keeper waves from a balcony above the clouds.',
    success: 'The lighthouse answers. A bridge of light opens all the way home.',
    detour: 'A keeper welcomes the travelers in and shows them a quiet path back home.'
  }
];
const TRIVIA_MINIGAME_LIBRARY = [
  ['Arena', 'At-risk players choose attack, defend, or grab cash.'],
  ['Chalices', 'Safe players poison cups; at-risk players choose a cup.'],
  ['Counting', 'Guess the final falling-eyeball count.'],
  ['Decisions Decisions', 'Secretly take or abstain from the central cash pile.'],
  ['Dice', 'Safe players set the threshold; at-risk players roll.'],
  ['Dictation', 'Race to type matching words from the host passage.'],
  ['Donations', 'Secretly donate cash to another at-risk player.'],
  ['Drawn & Quartered', 'Draw the prompt and vote for the worst drawing.'],
  ['Dumb Waiters', 'Choose a side; the heavier split side crashes.'],
  ['Fingers', 'Sever a finger to disable one numbered answer.'],
  ['Gifts', 'Open mystery boxes and receive their effects.'],
  ['Greed', 'Secretly choose an amount; high and low extremes die.'],
  ['High Rollers', 'Roll dice and avoid the highest total.'],
  ['Lock & Key', 'Find the one working key in the shared pool.'],
  ['Loser Wheel', 'Spin the five-death, one-life wheel.'],
  ['Math', 'Solve rapid arithmetic; wrong answers stun.'],
  ['Memory', 'Recreate the briefly shown tile pattern.'],
  ['Mind Meld', 'Avoid matching another player\'s category answer.'],
  ['Mirror', 'Safe players provide decoys; at-risk players identify Mildred\'s word.'],
  ['Password', 'Guess a secret word with Wordle-style feedback.'],
  ['Patterns', 'Memorize and recall card colors or icons.'],
  ['Pegs', 'Safe players hide skulls; at-risk players drop chips.'],
  ['Pits', 'Secretly choose fewer sleeping bags than at-risk players.'],
  ['Pouring', 'Pour to 100% without overflowing or scoring below a safe player.'],
  ['Quiplash', 'Write funny answers and vote head-to-head.'],
  ['Roasted', 'Cook to the target shade before it vanishes.'],
  ['Rules', 'Solve logic puzzles using the displayed conditional rules.'],
  ['Skewers', 'Safe players place traps; at-risk players hide.'],
  ['Skull Dice', 'Build a score to 21 without busting.'],
  ['Words', 'Spell the longest word from a random letter pool.'],
  ['Worst Answer', 'Write answers; the room votes for the worst one.']
].map(([title, mechanic]) => ({
  title,
  mechanic,
  question: mechanic + ' In this compatible round, choose the marked safe option.',
  choices: ['Safe option', 'Risky option', 'Hold cash', 'Skip'],
  answer: 'Safe option'
}));

const TRIVIA_SAFE_GAMES = new Set(['Chalices', 'Dice', 'Pegs', 'Skewers', 'Mirror', 'Password']);
const TRIVIA_RULES = {
  Arena: { prompt: 'Attack, defend, or grab cash.', actions: ['Attack', 'Defend', 'Grab cash'] },
  Chalices: { prompt: 'Safe players poison chalices; at-risk players choose a cup.' },
  Counting: { prompt: 'Guess the final eyeball count.' },
  'Decisions Decisions': { prompt: 'Take $2,000 or abstain?' },
  Dice: { prompt: 'Roll three dice and beat the safe player’s threshold.' },
  Dictation: { prompt: 'Type the matching passage word.' },
  Donations: { prompt: 'Give up to $500 secretly.' },
  'Drawn & Quartered': { prompt: 'Draw and submit the prompt.' },
  'Dumb Waiters': { prompt: 'Choose the left or right side.' },
  Fingers: { prompt: 'Sever one numbered finger.' },
  Gifts: { prompt: 'Open one mystery box.' },
  Greed: { prompt: 'Secretly choose a dollar amount from $0–$1,000.' },
  'High Rollers': { prompt: 'Roll all three dice.' },
  'Lock & Key': { prompt: 'Choose a key from the shared pool.' },
  'Loser Wheel': { prompt: 'Spin the wheel.' },
  Math: { prompt: 'Solve the arithmetic problem.' },
  Memory: { prompt: 'Recreate the tile pattern.' },
  'Mind Meld': { prompt: 'Name one answer for the category.' },
  Mirror: { prompt: 'Identify Mildred’s secret word.' },
  Password: { prompt: 'Type a guess for the at-risk player’s secret word.' },
  Patterns: { prompt: 'Recall the shown sequence.' },
  Pegs: { prompt: 'Drop a chip into the Plinko board.' },
  Pits: { prompt: 'Choose a sleeping bag.' },
  Pouring: { prompt: 'Pour blood to 95–100%.' },
  Quiplash: { prompt: 'Write a funny response.' },
  Roasted: { prompt: 'Set your marshmallow cooking shade.' },
  Rules: { prompt: 'Follow the conditional logic rule.' },
  Skewers: { prompt: 'Hide on a tile.' },
  'Skull Dice': { prompt: 'Roll or bank your score.' },
  Words: { prompt: 'Spell the longest word you can.' },
  'Worst Answer': { prompt: 'Write the worst answer.' }
};

const TRIVIA_MINIGAMES = {
  solo: TRIVIA_MINIGAME_LIBRARY.slice(0, 11),
  small: TRIVIA_MINIGAME_LIBRARY.slice(11, 22),
  large: TRIVIA_MINIGAME_LIBRARY.slice(22)
};

function triviaChallengeSucceeded(game, answer, safeAnswers, room) {
  if (answer == null) return false;
  const text = typeof answer === 'object' ? answer.text : answer;
  const action = typeof answer === 'object' ? answer.action : answer;
  const value = typeof answer === 'object' && answer.value != null ? Number(answer.value) : NaN;
  const safeValues = Object.values(safeAnswers || {});
  switch (game.title) {
    case 'Arena': return action === 'Defend';
    case 'Chalices': {
      const poison = safeValues.map(x => typeof x === 'object' ? x.action : x)[0];
      return Number(action) !== Number(poison);
    }
    case 'Counting': return Number.isFinite(value) && Math.abs(value - game.number) <= 8;
    case 'Decisions Decisions': return action === 'Abstain';
    case 'Dice': return Number.isFinite(value) && value >= game.threshold;
    case 'Dictation': return typeof text === 'string' && text.toLowerCase().trim().split(/\s+/).length >= 8;
    case 'Donations': return typeof answer === 'object' && value <= 500;
    case 'Drawn & Quartered': return typeof text === 'string' && text.trim().length >= 3;
    case 'Dumb Waiters': return action === game.target;
    case 'Fingers': return Number(action) >= 1 && Number(action) <= 4;
    case 'Gifts': return action !== 'Cursed box';
    case 'Greed': {
      const amounts = room.players.map(p => {
        const a = storyChallengeAnswer(room.triviaStory.challengeAnswers[p.id]);
        return Number.isFinite(a) ? a : 500;
      }).filter(Number.isFinite);
      if (!amounts.length) return true;
      const mine = storyChallengeAnswer(answer);
      return amounts.filter(a => a === Math.max(...amounts) || a === Math.min(...amounts)).indexOf(mine) === -1;
    }
    case 'High Rollers': return Number.isFinite(value) && value < 16;
    case 'Lock & Key': return Number(action) === game.key;
    case 'Loser Wheel': return action === 'Life';
    case 'Math': return (typeof answer === 'object' && Number(answer.score) >= 3) || Number(action) === 42;
    case 'Memory': return Array.isArray(answer) && answer.join(',') === game.sequence.join(',');
    case 'Mind Meld': {
      const answers = Object.values(room.triviaStory.challengeAnswers).map(storyChallengeAnswer);
      return typeof text === 'string' && text.trim() && answers.filter(v => v.toLowerCase() === text.toLowerCase()).length === 1;
    }
    case 'Mirror': return String(text).toUpperCase() === game.secretWord;
    case 'Password': return typeof text === 'string' && text.trim().length >= 4;
    case 'Patterns': return Array.isArray(answer) && answer.join(',') === game.sequence.join(',');
    case 'Pegs': return !game.skullSlots.includes(Number(action));
    case 'Pits': return Number(action) >= 1;
    case 'Pouring': return value >= 95 && value <= 100;
    case 'Quiplash': return typeof text === 'string' && text.trim().length >= 8;
    case 'Roasted': return value >= 45 && value <= 55;
    case 'Rules': {
      const correct = Number(game.number) % 2 === 0 ? 'Blue' : 'Red';
      return action === correct;
    }
    case 'Skewers': return !game.traps.includes(Number(action));
    case 'Skull Dice': return typeof answer === 'object' && value <= 21;
    case 'Words': return typeof text === 'string' && /^[a-z]{4,}$/i.test(text.trim());
    case 'Worst Answer': return typeof text === 'string' && text.trim().length >= 3;
  }
  return answer === game.correct;
}

function storyChallengeAnswer(answer) {
  if (typeof answer === 'object' && answer !== null) {
    if (answer.value != null) return Number(answer.value);
    if (typeof answer.action === 'string' && /^\d+$/.test(answer.action)) return Number(answer.action);
    if (typeof answer.text === 'string') return answer.text;
  }
  return typeof answer === 'string' ? answer : answer;
}

// ---------- games ----------
const G = {};

// Quip Clash: head-to-head answers to prompts
G.quip = {
  min: 3,
  start(room) { room.round = 0; this.round(room); },
  round(room) {
    if (++room.round > 2) return board(room, true);
    const ids = shuffle(room.players.map(p => p.id)), n = ids.length, ps = take(room, 'quip', QUIP, n);
    const tasks = {}; ids.forEach(i => tasks[i] = []);
    const qs = ids.map((_, k) => ({ prompt: ps[k % ps.length], a: [ids[k], ids[(k + 1) % n]], ans: {}, safeAnswers: {} }));
    qs.forEach((q, k) => q.a.forEach(id => tasks[id].push(k)));
    room.qs = qs; room.tasks = tasks;
    setPhase(room, {
      accept: 'submit', secs: 75,
      hv: { screen: 'wait', title: `Round ${room.round}: write your funniest answers!`, sub: 'Check your phone' },
      pv: p => ({ kind: 'texts', max: 60, tasks: tasks[p.id].map(k => ({ prompt: qs[k].prompt })) }),
      cb: () => {
        room.qs.forEach(q => q.a.forEach(id => {
          if (!q.ans[id]) q.ans[id] = q.safeAnswers[id] || quipSafetyAnswer(q, id);
        }));
        this.vote(room);
      }
    });
  },
  submit(room, p, d) {
    (room.tasks[p.id] || []).forEach((k, j) => {
      const q = room.qs[k], entry = (d || [])[j];
      if (entry && typeof entry === 'object' && entry.safety) q.ans[p.id] = q.safeAnswers[p.id] || quipSafetyAnswer(q, p.id);
      else {
        delete q.safeAnswers[p.id];
        q.ans[p.id] = clip(entry && typeof entry === 'object' ? entry.text : entry, 60) || quipSafetyAnswer(q, p.id);
      }
    });
    return true;
  },
  vote(room) {
    const matches = room.qs.map(q => ({ prompt: q.prompt, items: q.a.map(id => ({ text: q.ans[id] || '(no answer)', authors: [id] })) }));
    duels(room, matches, room.round, () => board(room, false, () => this.round(room)));
  }
};

// Shirt Showdown: slogans + drawings -> shirts -> vote
G.tko = {
  min: 3,
  start(room) {
    room.slogans = []; room.draws = [];
    this.slogans(room);
  },
  slogans(room, ids = room.players.map(p => p.id)) {
    room.stage = 'slogan';
    const pending = new Set(ids);
    setPhase(room, {
      accept: 'submit', secs: 90, need: pending,
      hv: { screen: 'wait', title: 'Write your own shirt slogans!', sub: 'Create at least three slogans on your phone' },
      pv: p => pending.has(p.id) ? { kind: 'slogans', max: 40, min: TKO_MIN_ITEMS, maxSlogans: TKO_MAX_SLOGANS } : waitPv('Your slogans are saved. Waiting for the others…')(),
      cb: () => {
        const missing = room.players.filter(p => room.slogans.filter(x => x.by === p.id).length < TKO_MIN_ITEMS).map(p => p.id);
        if (missing.length) this.slogans(room, missing);
        else this.draw(room);
      }
    });
  },
  draw(room, ids = room.players.map(p => p.id)) {
    room.stage = 'draw';
    const pending = new Set(ids);
    setPhase(room, {
      accept: 'submit', secs: 120, need: pending,
      hv: { screen: 'wait', title: 'Draw your own shirt art!', sub: 'Create at least three drawings on your phone' },
      pv: p => pending.has(p.id) ? { kind: 'draw', min: TKO_MIN_ITEMS, maxDrawings: TKO_MAX_DRAWINGS, maxDrawBytes: TKO_MAX_DRAW_BYTES } : waitPv('Your drawings are saved. Waiting for the others…')(),
      cb: () => {
        const missing = room.players.filter(p => room.draws.filter(x => x.by === p.id).length < TKO_MIN_ITEMS).map(p => p.id);
        if (missing.length) this.draw(room, missing);
        else this.design(room);
      }
    });
  },
  design(room) {
    room.stage = 'design';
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
    if (room.stage === 'slogan') {
      if (!Array.isArray(d) || d.length > TKO_MAX_SLOGANS) return `Submit between ${TKO_MIN_ITEMS} and ${TKO_MAX_SLOGANS} slogans.`;
      const slogans = d.map(t => clip(t, 40)).filter(Boolean);
      if (slogans.length < TKO_MIN_ITEMS) return `Write at least ${TKO_MIN_ITEMS} slogans before submitting.`;
      room.slogans.push(...slogans.map(text => ({ text, by: p.id })));
      return true;
    }
    if (room.stage === 'draw') {
      if (!Array.isArray(d) || d.length < TKO_MIN_ITEMS || d.length > TKO_MAX_DRAWINGS ||
        d.some(img => typeof img !== 'string' || !img.startsWith('data:image/png;base64,') || img.length >= 300000) ||
        d.reduce((total, img) => total + img.length, 0) > TKO_MAX_DRAW_BYTES) {
        return `Submit at least ${TKO_MIN_ITEMS} drawings (up to ${TKO_MAX_DRAWINGS}, within the upload size limit).`;
      }
      room.draws.push(...d.map(img => ({ img, by: p.id })));
      return true;
    }
    const o = room.opts[p.id]; d = d || {};
    const s = o.s[+d.s] || o.s[0], dr = o.d[+d.d] || o.d[0];
    room.shirts[p.id] = { text: s.text, img: dr.img, color: COLORS[+d.c] || COLORS[0], authors: [p.id, s.by, dr.by].filter(Boolean), entryAuthors: [p.id], sloganBy: s.by, artBy: dr.by };
    return true;
  },
  vote(room) {
    const sh = shuffle(room.players.map(p => room.shirts[p.id] || { text: '(blank shirt)', img: null, color: COLORS[5], authors: [p.id], entryAuthors: [p.id] }));
    duels(room, pairUp(sh, 'Which shirt wins?'), 1, () => board(room, true));
  }
};

// Job Jam: build interview answers out of other players' words
G.job = {
  min: 3,
  start(room) {
    room.stage = 'write'; room.phr = []; room.jr = 0;
    const ps = take(room, 'job', JQ, room.players.length * 3), t = {};
    room.players.forEach((p, i) => t[p.id] = [0, 1, 2].map(k => ps[3 * i + k]));
    setPhase(room, {
      accept: 'submit', secs: 70,
      hv: { screen: 'wait', title: 'Fill your word bank!', sub: 'Short answers. Others will use them against you.' },
      pv: p => ({ kind: 'texts', max: 30, tasks: t[p.id].map(prompt => ({ prompt })) }),
      cb: () => this.compose(room)
    });
  },
  compose(room) {
    if (++room.jr > 2) return board(room, true);
    const j = take(room, 'jobs', JOBS, 1)[0]; room.cur = j; room.stage = 'compose'; room.chips = {}; room.resp = {};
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

// Joke-tastic: build banks, combine three jokes, then vote head-to-head
G.joke = {
  min: 3,
  start(room) {
    room.jokeQuestions = [];
    room.jokePunchlines = [];
    room.jokeEntries = {};
    room.jokePairs = new Set();
    room.jokeUsedQuestions = new Set();
    room.jokeUsedPunchlines = new Set();
    this.bank(room, 'questions');
  },
  bank(room, stage, ids = room.players.map(p => p.id)) {
    room.stage = stage;
    const pending = new Set(ids);
    const questions = stage === 'questions';
    setPhase(room, {
      accept: 'submit', secs: 120, need: pending,
      hv: { screen: 'wait', title: questions ? 'Write joke questions!' : 'Write funny punchlines!', sub: 'Create 4–12 on your phone' },
      pv: p => pending.has(p.id)
        ? { kind: 'jokeBank', stage, min: 4, max: 12, maxLength: 120 }
        : waitPv('Your ideas are saved. Waiting for the others…')(),
      cb: () => {
        const entries = questions ? room.jokeQuestions : room.jokePunchlines;
        const missing = room.players.filter(p => entries.filter(x => x.by === p.id).length < 4).map(p => p.id);
        if (missing.length) this.bank(room, stage, missing);
        else if (questions) this.bank(room, 'punchlines');
        else this.compose(room);
      }
    });
  },
  compose(room, ids = room.players.map(p => p.id)) {
    room.stage = 'compose';
    const pending = new Set(ids);
    room.jokeQuestionsFor ||= {};
    room.jokePunchlinesFor ||= {};
    room.players.forEach(p => {
      if (room.jokeQuestionsFor[p.id]) return;
      const questions = uniqueTexts(room.jokeQuestions.filter(x => x.by !== p.id).map(x => x.text));
      const punchlines = uniqueTexts(room.jokePunchlines.filter(x => x.by !== p.id).map(x => x.text));
      const unusedQuestions = questions.filter(text => !room.jokeUsedQuestions.has(normalizeText(text)));
      const unusedPunchlines = punchlines.filter(text => !room.jokeUsedPunchlines.has(normalizeText(text)));
      room.jokeQuestionsFor[p.id] = shuffle(unusedQuestions.length >= 3 ? unusedQuestions : questions).slice(0, 12);
      room.jokePunchlinesFor[p.id] = shuffle(unusedPunchlines.length >= 3 ? unusedPunchlines : punchlines).slice(0, 12);
    });
    setPhase(room, {
      accept: 'submit', secs: 100, need: pending,
      hv: { screen: 'wait', title: 'Build three jokes!', sub: 'Pair one question and punchline at a time on your phone' },
      pv: p => pending.has(p.id)
        ? { kind: 'jokeCompose', questions: room.jokeQuestionsFor[p.id], punchlines: room.jokePunchlinesFor[p.id] }
        : waitPv('Your jokes are saved. Waiting for the others…')(),
      cb: () => {
        const missing = room.players.filter(p => !room.jokeEntries[p.id]).map(p => p.id);
        if (missing.length) this.compose(room, missing);
        else this.vote(room);
      }
    });
  },
  submit(room, p, data) {
    if (room.stage === 'questions' || room.stage === 'punchlines') {
      const questions = room.stage === 'questions';
      if (!Array.isArray(data) || data.length > 12) return 'Submit between 4 and 12 entries.';
      const entries = data.map(text => clip(text, 120)).filter(Boolean);
      if (entries.length < 4) return 'Write at least four entries before submitting.';
      const keys = entries.map(normalizeText);
      if (keys.some(key => !key) || new Set(keys).size !== keys.length) {
        return questions ? 'Each joke question must be unique.' : 'Each punchline must be unique.';
      }
      if (questions) room.jokeQuestions.push(...entries.map(text => ({ text, by: p.id })));
      else room.jokePunchlines.push(...entries.map(text => ({ text, by: p.id })));
      return true;
    }

    const questions = room.jokeQuestionsFor[p.id] || [];
    const punchlines = room.jokePunchlinesFor[p.id] || [];
    if (!Array.isArray(data) || data.length !== 3 || questions.length < 3 || !punchlines.length ||
      data.some(x => !x || !Number.isInteger(x.question) || !questions[x.question] ||
        !Number.isInteger(x.punchline) || !punchlines[x.punchline])) {
      return 'Choose a question and punchline for each of your three jokes.';
    }
    const questionIndexes = data.map(x => x.question);
    const punchlineIndexes = data.map(x => x.punchline);
    if (new Set(questionIndexes).size !== questionIndexes.length) return 'Use a different question for each joke.';
    if (new Set(punchlineIndexes).size !== punchlineIndexes.length) return 'Use a different punchline for each joke.';
    const jokes = data.map(x => ({ question: questions[x.question], punchline: punchlines[x.punchline] }));
    const keys = jokes.map(x => JSON.stringify([normalizeText(x.question), normalizeText(x.punchline)]));
    if (new Set(keys).size !== keys.length) {
      return 'Choose three different question and punchline pairings.';
    }
    jokes.forEach(x => {
      room.jokeUsedQuestions.add(normalizeText(x.question));
      room.jokeUsedPunchlines.add(normalizeText(x.punchline));
    });
    keys.forEach(key => room.jokePairs.add(key));
    room.jokeEntries[p.id] = jokes.map(x => ({
      text: `Q: ${x.question}\nA: ${x.punchline}`,
      authors: [p.id]
    }));
    return true;
  },
  vote(room) {
    const seen = new Set();
    const jokes = shuffle(room.players.flatMap(p => room.jokeEntries[p.id] || []).filter(joke => {
      const key = normalizeText(joke.text);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    }));
    duels(room, pairUp(jokes, 'Which joke is funnier?'), 1, () => board(room, true));
  }
};

// Secret Identity: all but one player share a secret word.
G.secret = {
  min: 3,
  start(room) { room.secretRound = 0; this.round(room); },
  round(room) {
    if (++room.secretRound > 3) return board(room, true);
    const pair = rnd(SECRET_IDENTITIES), outsider = rnd(room.players).id;
    room.secretOutsider = outsider; room.secretWords = pair; room.secretClues = {};
    setPhase(room, {
      accept: 'submit', secs: 45,
      hv: { screen: 'wait', title: `Round ${room.secretRound}: Secret Identity`, sub: 'Read your private word and submit a clue without saying it.' },
      pv: p => ({ kind: 'secretIdentity', word: p.id === outsider ? pair[1] : pair[0] }),
      cb: () => this.revealClues(room)
    });
  },
  submit(room, p, d) { room.secretClues[p.id] = clip(typeof d === 'string' ? d : d?.text, 60) || '...'; return true; },
  revealClues(room) {
    room.players.forEach(p => { if (!room.secretClues[p.id]) room.secretClues[p.id] = '...'; });
    setPhase(room, {
      secs: 12,
      hv: { screen: 'answers', title: 'Compare the clues!', list: room.players.map(p => ({ name: p.name, val: room.secretClues[p.id] })) },
      cb: () => this.accuse(room)
    });
  },
  accuse(room) {
    room.acc = {};
    setPhase(room, {
      accept: 'accuse', secs: 25,
      hv: { screen: 'wait', title: 'Who has the different identity?', sub: 'Discuss, then vote on your phone.' },
      pv: p => ({ kind: 'accuse', prompt: 'Who has the different identity?', players: room.players.filter(x => x.id !== p.id).map(x => ({ id: x.id, name: x.name })) }),
      cb: () => this.reveal(room)
    });
  },
  reveal(room) {
    const c = {}; Object.values(room.acc).forEach(id => c[id] = (c[id] || 0) + 1);
    const mx = Math.max(0, ...Object.values(c));
    const caught = (c[room.secretOutsider] || 0) > 0 && c[room.secretOutsider] === mx &&
      Object.values(c).filter(n => n === mx).length === 1;
    if (caught) Object.entries(room.acc).forEach(([v, id]) => { if (id === room.secretOutsider) score(room, v, 500); });
    else score(room, room.secretOutsider, 1000);
    setPhase(room, {
      secs: 8,
      hv: { screen: 'wait', title: `${nm(room, room.secretOutsider)} had the different identity!`, sub: `The identities were ${room.secretWords[0]} / ${room.secretWords[1]}.` },
      cb: () => board(room, false, () => this.round(room))
    });
  }
};

// The Categories: unique answers score more than repeated answers.
G.categories = {
  min: 3,
  start(room) { room.categoryRound = 0; this.round(room); },
  round(room) {
    if (++room.categoryRound > 3) return board(room, true);
    room.category = take(room, 'categories', CATEGORIES, 1)[0]; room.categoryAnswers = {};
    setPhase(room, {
      accept: 'submit', secs: 45,
      hv: { screen: 'wait', title: `Category ${room.categoryRound}: ${room.category}`, sub: 'Submit one answer on your phone.' },
      pv: p => ({ kind: 'category', prompt: room.category }),
      cb: () => this.reveal(room)
    });
  },
  submit(room, p, d) { room.categoryAnswers[p.id] = clip(typeof d === 'string' ? d : d?.text, 60) || '...'; return true; },
  reveal(room) {
    const counts = {};
    Object.values(room.categoryAnswers).forEach(answer => { const key = normalizeText(answer); counts[key] = (counts[key] || 0) + 1; });
    Object.entries(room.categoryAnswers).forEach(([id, answer]) => score(room, id, (counts[normalizeText(answer)] || 0) === 1 ? 100 : 50));
    setPhase(room, {
      secs: 8,
      hv: { screen: 'answers', title: room.category, list: room.players.map(p => ({ name: p.name, val: room.categoryAnswers[p.id] || '...' })) },
      cb: () => board(room, false, () => this.round(room))
    });
  }
};

// Caption Chaos: caption a picture, then vote captions head-to-head.
G.caption = {
  min: 3,
  start(room) { room.captionRound = 0; this.round(room); },
  round(room) {
    if (++room.captionRound > 3) return board(room, true);
    room.captionPicture = take(room, 'captions', CAPTION_PICS, 1)[0]; room.captionAnswers = {};
    setPhase(room, {
      accept: 'submit', secs: 60,
      hv: { screen: 'wait', title: `Caption ${room.captionRound}`, sub: 'Write the funniest caption for the picture.', picture: room.captionPicture },
      pv: p => ({ kind: 'caption', picture: room.captionPicture }),
      cb: () => this.vote(room)
    });
  },
  submit(room, p, d) { room.captionAnswers[p.id] = clip(typeof d === 'string' ? d : d?.text, 100) || '...'; return true; },
  vote(room) {
    const items = room.players.map(p => ({ text: room.captionAnswers[p.id] || '...', authors: [p.id] }));
    duels(room, pairUp(items, 'Which caption is funniest?').map(match => ({ ...match, picture: room.captionPicture })), 1,
      () => board(room, false, () => this.round(room)));
  }
};

// Wits & Wagers: estimate the answer, then wager on the closest guess
G.wits = {
  min: 3,
  start(room) { room.wr = 0; this.round(room); },
  round(room) {
    if (++room.wr > 3) return board(room, true);
    room.wits = { question: take(room, 'wits', WITSQ, 1)[0], guesses: {}, bets: {}, betting: false };
    setPhase(room, {
      accept: 'submit', secs: 45,
      hv: { screen: 'wait', title: `Round ${room.wr}: make your best guess!`, sub: room.wits.question.q },
      pv: () => ({ kind: 'number', prompt: room.wits.question.q, max: 100000 }),
      cb: () => this.bets(room)
    });
  },
  bets(room) {
    room.wits.betting = true;
    room.players.forEach(p => {
      if (!Number.isFinite(room.wits.guesses[p.id])) room.wits.guesses[p.id] = 0;
    });
    const guesses = room.players.map(p => ({ id: p.id, name: p.name, guess: room.wits.guesses[p.id] }))
      .sort((a, b) => a.guess - b.guess);
    setPhase(room, {
      accept: 'submit', secs: 35,
      hv: { screen: 'wager', question: room.wits.question.q, guesses, wagers: [] },
      pv: () => ({ kind: 'bet', choices: guesses, maxStake: 3 }),
      cb: () => this.reveal(room)
    });
  },
  submit(room, p, data) {
    if (room.accept !== 'submit') return 'This round is not accepting an answer.';
    if (!room.wits.betting) {
      const guess = Number(data);
      room.wits.guesses[p.id] = Number.isFinite(guess) ? Math.max(0, Math.min(100000, Math.round(guess))) : 0;
      return true;
    }
    const choice = room.players.find(x => x.id === data?.choice);
    const stake = Math.max(1, Math.min(3, Math.round(Number(data?.stake)) || 1));
    if (!choice) return 'Choose one of the guesses on screen.';
    room.wits.bets[p.id] = { choice: choice.id, stake };
    room.hv.wagers = this.wagerList(room);
    return true;
  },
  wagerList(room) {
    return Object.entries(room.wits.bets).map(([id, bet]) => ({
      bettor: nm(room, id), targetId: bet.choice, stake: bet.stake
    }));
  },
  reveal(room) {
    const { answer } = room.wits.question;
    const closest = Math.min(...room.players.map(p => Math.abs(room.wits.guesses[p.id] - answer)));
    const winners = new Set(room.players.filter(p => Math.abs(room.wits.guesses[p.id] - answer) === closest).map(p => p.id));
    winners.forEach(id => score(room, id, 100));
    Object.entries(room.wits.bets).forEach(([id, bet]) => {
      if (winners.has(bet.choice)) score(room, id, bet.stake * 200);
    });
    const guesses = room.players.map(p => ({ id: p.id, name: p.name, guess: room.wits.guesses[p.id] }))
      .sort((a, b) => a.guess - b.guess);
    setPhase(room, {
      secs: 7,
      hv: { screen: 'witsReveal', question: room.wits.question.q, answer, guesses,
        winners: [...winners], wagers: this.wagerList(room) },
      pv: waitPv('The answer is on the big screen!'),
      cb: () => board(room, false, () => this.round(room))
    });
  }
};

// Trivia Party: direct multi-round trivia with special speed rounds.
G.trivia = {
  min: 3,
  start(room) {
    room.players.forEach(p => { p.score = 0; p.triviaStreak = 0; });
    room.triviaStory = { round: 0, roundLimit: 8, specialRounds: new Set([3,6,8]), questions: shuffle(TRIVIA_QUESTIONS).slice(0,8), answers: {}, answerTimes: {} };
    this.nextRound(room);
  },
  nextRound(room) {
    const story = room.triviaStory;
    if (story.round >= story.roundLimit) return this.finish(room);
    const question = story.questions[story.round];
    if (!question) return this.finish(room);
    const choices = shuffle(question.choices);
    story.round++; story.phase = 'question'; story.special = story.specialRounds.has(story.round);
    story.current = question; story.choices = choices; story.correct = choices.indexOf(question.answer);
    story.answers = {}; story.answerTimes = {}; story.startedAt = Date.now();
    setPhase(room, { accept: 'submit', secs: story.special ? 10 : 25,
      hv: { screen:'trivia-question', round:story.round, roundLimit:story.roundLimit, title:'Trivia', special:story.special, question:question.question, choices, playersRequired:room.players.length, players:this.roster(room) },
      pv: p => ({ kind:'triviaQuestion', title:'Trivia', special:story.special, question:question.question, choices }),
      cb: () => this.resolveRound(room)
    });
  },
  roster(room) { return room.players.map(p => ({ id:p.id,name:p.name,av:p.av,score:p.score||0,streak:p.triviaStreak||0,done:room.need.has(p.id)&&room.done.has(p.id) })); },
  resolveRound(room) {
    const story=room.triviaStory, results={};
    room.players.forEach(p => {
      if (story.answers[p.id] === story.correct) {
        p.triviaStreak=(p.triviaStreak||0)+1;
        const elapsed=story.answerTimes[p.id]||25;
        const speedBonus=story.special?Math.max(0,100-elapsed*8):Math.max(0,50-elapsed*2);
        const points=100+speedBonus+Math.min(150,(p.triviaStreak-1)*25);
        p.score=(p.score||0)+points; results[p.id]='Correct · +'+points;
      } else { p.triviaStreak=0; results[p.id]=story.answers[p.id]==null?'No answer':'Incorrect'; }
    });
    setPhase(room, { secs:5,
      hv:{ screen:'trivia-standings', kicker:'Round '+story.round+(story.special?' · Speed round':''), title:'Round '+story.round+' standings', special:story.special, question:story.current.question, choices:story.choices, correct:story.correct, sub:'Correct: '+story.current.answer, players:this.roster(room).map(p=>({...p,result:results[p.id]||''})) },
      pv:p=>({kind:'storyWait',title:'Round '+story.round,msg:results[p.id]||'Round complete.'}),
      cb:()=>this.nextRound(room)
    });
  },
  finish(room) {
    const ranked=[...room.players].sort((a,b)=>(b.score||0)-(a.score||0)); const high=ranked[0]?.score||0;
    const winners=ranked.filter(p=>(p.score||0)===high); const winnerNames=winners.map(p=>p.name).join(' & ')||'No players';
    setPhase(room,{ hv:{screen:'trivia-ending',title:'Final scoreboard',winner:winners.length>1?'Winners: '+winnerNames:winnerNames+' wins!',players:this.roster(room)}, pv:waitPv(winners.length>1?'Winners: '+winnerNames:winnerNames+' wins!') });
  },
  submit(room,p,data) {
    const story=room.triviaStory;
    if(!story||room.accept!== 'submit'||story.phase!=='question')return 'This round is not accepting answers.';
    if(!Number.isInteger(data)||data<0||data>=story.choices.length)return 'Tap one of the answer buttons.';
    story.answers[p.id]=data; story.answerTimes[p.id]=(Date.now()-story.startedAt)/1000; return true;
  }
};

// Mafia: secret roles, night actions, discussion, and town votes
G.mafia = {
  min: 5,
  start(room) {
    const ids = shuffle(room.players.map(p => p.id));
    const mafiaCount = ids.length >= 7 ? 2 : 1;
    const roles = {};
    ids.forEach((id, i) => { roles[id] = i < mafiaCount ? 'mafia' : i === mafiaCount ? 'detective' : i === mafiaCount + 1 ? 'doctor' : 'villager'; });
    room.mafia = { roles, alive: new Set(ids), day: 0, actions: {}, acc: {} };
    const descriptions = {
      mafia: 'Work with the other Mafia. Each night, choose a player to eliminate.',
      detective: 'Each night, investigate one player to learn whether they are Mafia.',
      doctor: 'Each night, choose one player to protect from elimination.',
      villager: 'You have no night action. Listen closely and help the town find the Mafia.'
    };
    setPhase(room, {
      secs: 12,
      hv: { screen: 'wait', title: 'Secret roles dealt!', sub: 'Check your phone and keep your role secret.' },
      pv: p => ({
        kind: 'role',
        role: room.mafia.roles[p.id],
        description: descriptions[room.mafia.roles[p.id]],
        teammates: room.mafia.roles[p.id] === 'mafia'
          ? room.players.filter(x => x.id !== p.id && room.mafia.roles[x.id] === 'mafia').map(x => x.name)
          : []
      }),
      cb: () => this.night(room)
    });
  },
  checkEnd(room) {
    const alive = [...room.mafia.alive];
    const mafia = alive.filter(id => room.mafia.roles[id] === 'mafia').length;
    const town = alive.length - mafia;
    if (mafia === 0) { this.finish(room, 'Town'); return true; }
    if (mafia >= town) { this.finish(room, 'Mafia'); return true; }
    return false;
  },
  finish(room, winner) {
    room.players.forEach(p => { if ((room.mafia.roles[p.id] === 'mafia') === (winner === 'Mafia')) score(room, p.id, 500); });
    setPhase(room, {
      hv: {
        screen: 'board', final: true, winner: `${winner} wins!`,
        roles: room.players.map(p => ({ name: p.name, role: room.mafia.roles[p.id] }))
      },
      pv: waitPv(`${winner} wins!`)
    });
  },
  night(room) {
    if (this.checkEnd(room)) return;
    room.mafia.day++;
    room.mafia.actions = {};
    const alive = room.players.filter(p => room.mafia.alive.has(p.id));
    const actionable = new Set(alive.filter(p => ['mafia', 'detective', 'doctor'].includes(room.mafia.roles[p.id])).map(p => p.id));
    setPhase(room, {
      accept: 'submit', secs: 35, need: actionable,
      hv: { screen: 'wait', title: `Night ${room.mafia.day}`, sub: 'Everyone, close your eyes. Townspeople stay asleep while night roles use their phones quietly.' },
      pv: p => {
        if (!room.mafia.alive.has(p.id)) return waitPv('You are out of the game. Watch the big screen.')();
        const role = room.mafia.roles[p.id];
        if (!actionable.has(p.id)) return waitPv('You are a townsperson with no night action. Keep your eyes closed; the night will pass soon.')();
        const choices = alive.filter(x => role === 'mafia'
          ? room.mafia.roles[x.id] !== 'mafia'
          : role === 'doctor' || x.id !== p.id);
        const titles = { mafia: 'Choose someone to eliminate', detective: 'Choose someone to investigate', doctor: 'Choose someone to protect' };
        return { kind: 'target', title: titles[role], role, choices: choices.map(x => ({ id: x.id, name: x.name })) };
      },
      cb: () => this.morning(room)
    });
  },
  submit(room, p, data) {
    if (room.game !== 'mafia' || !room.mafia.alive.has(p.id)) return 'You are not active in this night.';
    if (data?.skip === true) {
      delete room.mafia.actions[p.id];
      return true;
    }
    const role = room.mafia.roles[p.id], target = room.players.find(x => x.id === data?.target);
    if (!['mafia', 'detective', 'doctor'].includes(role) || !target || !room.mafia.alive.has(target.id)) return 'Choose a living player.';
    if (role === 'mafia' && room.mafia.roles[target.id] === 'mafia') return 'Mafia cannot target another Mafia player.';
    if (role === 'detective' && target.id === p.id) return 'Choose another player to investigate.';
    room.mafia.actions[p.id] = target.id;
    return true;
  },
  morning(room) {
    if (this.checkEnd(room)) return;
    const { roles, alive, actions } = room.mafia;
    const mafiaVotes = Object.entries(actions).filter(([id]) => roles[id] === 'mafia').map(([, target]) => target);
    const doctor = Object.entries(actions).find(([id]) => roles[id] === 'doctor');
    const detective = Object.entries(actions).find(([id]) => roles[id] === 'detective');
    let eliminated = null;
    if (mafiaVotes.length) {
      const counts = {};
      mafiaVotes.forEach(id => counts[id] = (counts[id] || 0) + 1);
      const max = Math.max(...Object.values(counts));
      const targets = Object.keys(counts).filter(id => counts[id] === max);
      eliminated = rnd(targets);
      if (doctor?.[1] === eliminated) eliminated = null;
      else alive.delete(eliminated);
    }
    const investigation = detective && alive.has(detective[0])
      ? { id: detective[0], target: detective[1], role: roles[detective[1]] }
      : null;
    const morning = eliminated
      ? `${nm(room, eliminated)} was eliminated overnight (${roles[eliminated]}).`
      : 'No one was eliminated overnight.';
    setPhase(room, {
      secs: 8,
      hv: { screen: 'wait', title: `Day ${room.mafia.day}`, sub: morning },
      pv: p => investigation?.id === p.id
        ? { kind: 'notice', title: 'Investigation result', text: `${nm(room, investigation.target)} is ${investigation.role === 'mafia' ? 'Mafia' : 'not Mafia'}.` }
        : waitPv('Morning is here. Look at the big screen.')(),
      cb: () => { if (!this.checkEnd(room)) this.day(room); }
    });
  },
  day(room) {
    setPhase(room, {
      secs: 25,
      hv: { screen: 'wait', title: `Day ${room.mafia.day}: discuss`, sub: 'Who do you think is Mafia? Talk it out!' },
      cb: () => this.vote(room)
    });
  },
  vote(room) {
    room.mafia.acc = {};
    const alive = room.players.filter(p => room.mafia.alive.has(p.id));
    const voters = new Set(alive.map(p => p.id));
    setPhase(room, {
      accept: 'accuse', secs: 30, need: voters,
      hv: { screen: 'wait', title: 'Vote to eliminate someone', sub: 'Choose one living player on your phone.' },
      pv: p => room.mafia.alive.has(p.id)
        ? { kind: 'accuse', players: room.players.filter(x => room.mafia.alive.has(x.id) && x.id !== p.id).map(x => ({ id: x.id, name: x.name })) }
        : waitPv('You are out of the game. Watch the big screen.')(),
      cb: () => this.revealVote(room)
    });
  },
  revealVote(room) {
    const counts = {};
    Object.values(room.mafia.acc).forEach(id => counts[id] = (counts[id] || 0) + 1);
    const max = Math.max(0, ...Object.values(counts));
    const targets = Object.keys(counts).filter(id => counts[id] === max);
    const eliminated = targets.length === 1 ? targets[0] : null;
    if (eliminated) room.mafia.alive.delete(eliminated);
    const result = eliminated
      ? `${nm(room, eliminated)} was voted out (${room.mafia.roles[eliminated]}).`
      : 'The vote was tied. No one was eliminated.';
    setPhase(room, {
      secs: 7,
      hv: { screen: 'wait', title: `Day ${room.mafia.day}`, sub: result },
      cb: () => { if (!this.checkEnd(room)) this.night(room); }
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
        room = { code: newCode(), players: [], tok: 0, done: new Set(), need: new Set(), hv: {}, pv: waitPv(''), game: null, decks: {}, last: Date.now() };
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
      if (m.t === 'skip') {
        fire(room);
        return;
      }
      if (m.t === 'leave') {
        clearTimeout(room.timer);
        room.host = null;
        room.players.forEach(p => {
          if (p.ws) {
            send(p.ws, { t: 'left' });
            p.ws.room = null;
            p.ws.close();
            p.ws = null;
          }
        });
        delete rooms[room.code];
        ws.room = null; ws.isHost = false; ws.close();
      }
      else if (m.t === 'pick' && G[m.game] && room.hv.screen === 'menu') pick(room, m.game);
      else if (m.t === 'menu') menu(room);
      else if (m.t === 'kick' && room.hv.screen === 'lobby') {
        const p = room.players.find(x => x.id === m.id);
        if (p) { send(p.ws, { t: 'kicked' }); removePlayer(room, p); if (p.ws) p.ws.close(); }
      }
      else if (m.t === 'start' && room.hv.screen === 'lobby') {
        if (room.players.length < G[room.game].min) return send(ws, { t: 'err', msg: `Need at least ${G[room.game].min} players` });
        G[room.game].start(room);
      }
      return;
    }
    const p = room.players.find(x => x.id === ws.pid); if (!p) return;
    if (m.t === 'leave') {
      send(ws, { t: 'left' });
      removePlayer(room, p);
      ws.close();
      return;
    }
    if (m.t === 'safety' && room.game === 'quip' && room.accept === 'submit' && room.need.has(p.id) && !room.done.has(p.id)) {
      const task = Number.isInteger(m.i) ? room.tasks[p.id]?.[m.i] : undefined;
      if (task !== undefined) send(ws, { t: 'safety', i: m.i, answer: quipSafetyAnswer(room.qs[task], p.id) });
      return;
    }
    if (!room.need.has(p.id) || room.done.has(p.id)) return;
    if (m.t === 'submit' && room.accept === 'submit') {
      const result = G[room.game].submit(room, p, m.data);
      if (result === true) mark(room, p);
      else if (typeof result === 'string') send(ws, { t: 'err', msg: result });
    }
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
