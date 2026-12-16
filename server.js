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
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const uid = () => Math.random().toString(36).slice(2, 10);
const take = (room, key, pool, count) => {
  if (!room.decks[key]?.length) room.decks[key] = shuffle(pool);
  return room.decks[key].splice(0, count);
};
const newCode = () => { let c; do c = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.random() * 24 | 0]).join(''); while (rooms[c]); return c; };
const nm = (room, id) => (room.players.find(p => p.id === id) || {}).name || '?';
const score = (room, id, n) => { const p = room.players.find(x => x.id === id); if (p) p.score += n; };
const AVS = ['😀','😎','🤠','🦄','🐸','🐙','🦊','🤖','👻','🐼','🔥','🍕','😃','😄','😁','😆','😅','😂','🙂','🙃','😉','😊','🥰','🤩','🥳','🤓','🥸','🧐','😇','😈','🤡','👹','👺','💀','☠️','👽','👾','🎃','🧙','🧛','🧟','🧚','🧜','🥷','🦸','🐶','🐱','🐭','🐹','🐰','🦁','🐯','🐻','🐨','🐵','🐧','🦉','🦋','🐢','🐬','🦈','🦖','🦕','🐝','🐞','🐴','🐮','🐷','🐔','🦆','🦜','🐲','🐺','🐘','🦒','🦓','🦛','🦏','🦩','🦔','🦦','🦥','🦧','🦨','🦡','🐠','🐳','🦭','🪼','🦀','🦞','🐊','🦎','🐌','🍉','🍓','🍒','🍍','🥑','🌮','🍟','🍩','🍪','🍰','🍿','🍔','🍦','🥨','🍄','🌈','⭐','🌙','⚽','🏀','🎸','🎤','🚀','🛸','💎','👑','🧸','🧠','🪄','🔮','🎲','🎯','🛹','🚂','🌻','🌵'];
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
function removePlayer(room, p) {
  const i = room.players.indexOf(p);
  if (i < 0) return;
  room.players.splice(i, 1);
  room.mafia?.alive.delete(p.id);
  room.need.delete(p.id);
  room.done.delete(p.id);
  if (p.ws) p.ws.room = null;
  push(room, true);
  if (room.accept && room.need.size === 0) fire(room);
  else if (room.accept && [...room.need].every(id => room.done.has(id))) fire(room);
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
const QUIP = [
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
  "A secret hobby of a bored king", "A bad title for a documentary about socks", "The worst welcome message at a haunted hotel"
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
  "A questionable use for a rubber duck"
];
const JOBS = [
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
  { job: "Museum Snack Seller", q: "How do you handle a difficult customer?" }, { job: "Dinosaur Veterinarian", q: "What is your most unusual skill?" }
];
const FILL = ["I", "my", "and", "the", "with", "is", "a", "because", "you", "will", "but", "very", "to", "of"];
const FAKEQ = [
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
  { q: "How good are you at telling stories?", lo: "Confusing", hi: "Mesmerizing" }, { q: "How likely are you to challenge a stranger to a duel?", lo: "Never", hi: "Right now" }
];
const WITSQ = [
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
  { q: "How many dots are on a pair of standard six-sided dice, total?", answer: 42 }
];
const MURDER_QS = [
  { q: "Which planet is known for its prominent rings?", choices: ["Mars", "Saturn", "Venus", "Mercury"], answer: "Saturn" },
  { q: "What is the chemical symbol for gold?", choices: ["Ag", "Au", "Gd", "Go"], answer: "Au" },
  { q: "How many sides does a hexagon have?", choices: ["Five", "Six", "Seven", "Eight"], answer: "Six" },
  { q: "Which is the largest ocean on Earth?", choices: ["Atlantic", "Indian", "Arctic", "Pacific"], answer: "Pacific" },
  { q: "At sea level, water boils at which temperature in Celsius?", choices: ["80°", "90°", "100°", "120°"], answer: "100°" },
  { q: "Which animal is a mammal that can fly?", choices: ["Penguin", "Bat", "Flying fish", "Ostrich"], answer: "Bat" },
  { q: "How many minutes are in three hours?", choices: ["120", "150", "180", "210"], answer: "180" },
  { q: "Which part of a plant usually absorbs water from soil?", choices: ["Flower", "Leaf", "Root", "Stem"], answer: "Root" },
  { q: "What is the name of the galaxy that contains our Solar System?", choices: ["Andromeda", "Milky Way", "Whirlpool", "Sombrero"], answer: "Milky Way" },
  { q: "Which instrument measures temperature?", choices: ["Barometer", "Compass", "Thermometer", "Telescope"], answer: "Thermometer" },
  { q: "How many strings does a standard violin have?", choices: ["Three", "Four", "Five", "Six"], answer: "Four" },
  { q: "Which of these is a prime number?", choices: ["21", "27", "29", "33"], answer: "29" },
  { q: "What is the largest hot desert on Earth?", choices: ["Gobi", "Sahara", "Kalahari", "Mojave"], answer: "Sahara" },
  { q: "Which gas do plants absorb from the atmosphere?", choices: ["Oxygen", "Helium", "Carbon dioxide", "Hydrogen"], answer: "Carbon dioxide" },
  { q: "What is the freezing point of water in Celsius?", choices: ["0°", "10°", "32°", "100°"], answer: "0°" },
  { q: "Which shape has exactly three sides?", choices: ["Pentagon", "Triangle", "Trapezoid", "Hexagon"], answer: "Triangle" },
  { q: "What is the closest star to Earth?", choices: ["Sirius", "The Sun", "Proxima Centauri", "Vega"], answer: "The Sun" },
  { q: "How many days are there in a leap year?", choices: ["364", "365", "366", "367"], answer: "366" }
];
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

// Joke-tastic: build a bank, combine five jokes, then vote head-to-head
G.joke = {
  min: 3,
  start(room) {
    room.jokeQuestions = [];
    room.jokePunchlines = [];
    room.jokeEntries = {};
    room.jokePairs = new Set();
    this.bank(room, 'questions');
  },
  bank(room, stage, ids = room.players.map(p => p.id)) {
    room.stage = stage;
    const pending = new Set(ids);
    const questions = stage === 'questions';
    setPhase(room, {
      accept: 'submit', secs: 120, need: pending,
      hv: { screen: 'wait', title: questions ? 'Write joke questions!' : 'Write funny punchlines!', sub: 'Create at least four on your phone' },
      pv: p => pending.has(p.id)
        ? { kind: 'jokeBank', stage, min: 4, max: 20, maxLength: 120 }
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
      room.jokeQuestionsFor[p.id] = shuffle(room.jokeQuestions.filter(x => x.by !== p.id).map(x => x.text));
      room.jokePunchlinesFor[p.id] = [...new Set(shuffle(room.jokePunchlines.filter(x => x.by !== p.id).map(x => x.text)))];
    });
    setPhase(room, {
      accept: 'submit', secs: 100, need: pending,
      hv: { screen: 'wait', title: 'Build five jokes!', sub: 'Pair each question with a punchline on your phone' },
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
      if (!Array.isArray(data) || data.length > 20) return 'Submit between 4 and 20 entries.';
      const entries = data.map(text => clip(text, 120)).filter(Boolean);
      if (entries.length < 4) return 'Write at least four entries before submitting.';
      if (questions) {
        const keys = entries.map(text => text.toLowerCase());
        if (new Set(keys).size !== keys.length) return 'Each joke question must be unique.';
        const existing = new Set(room.jokeQuestions.map(x => x.text.toLowerCase()));
        if (keys.some(key => existing.has(key))) return 'Joke questions must be different from everyone else’s.';
        room.jokeQuestions.push(...entries.map(text => ({ text, by: p.id })));
      } else {
        room.jokePunchlines.push(...entries.map(text => ({ text, by: p.id })));
      }
      return true;
    }

    const questions = room.jokeQuestionsFor[p.id] || [];
    const punchlines = room.jokePunchlinesFor[p.id] || [];
    if (!Array.isArray(data) || data.length !== 5 || questions.length < 5 || !punchlines.length ||
      data.some(x => !x || !Number.isInteger(x.question) || !questions[x.question] ||
        !Number.isInteger(x.punchline) || !punchlines[x.punchline])) {
      return 'Choose a question and punchline for each of your five jokes.';
    }
    const questionIndexes = data.map(x => x.question);
    if (new Set(questionIndexes).size !== questionIndexes.length) return 'Use a different question for each joke.';
    const jokes = data.map(x => ({ question: questions[x.question], punchline: punchlines[x.punchline] }));
    const keys = jokes.map(x => JSON.stringify([x.question.toLowerCase(), x.punchline.toLowerCase()]));
    if (new Set(keys).size !== keys.length || keys.some(key => room.jokePairs.has(key))) {
      return 'That question and punchline are already paired. Choose a different pairing.';
    }
    keys.forEach(key => room.jokePairs.add(key));
    room.jokeEntries[p.id] = jokes.map(x => ({
      text: `Q: ${x.question}\n\n${x.punchline}`,
      authors: [p.id]
    }));
    return true;
  },
  vote(room) {
    const jokes = shuffle(room.players.flatMap(p => room.jokeEntries[p.id] || []));
    duels(room, pairUp(jokes, 'Which joke is funnier?'), 1, () => board(room, true));
  }
};

// Fake Out: one player doesn't know the question
G.fake = {
  min: 3,
  start(room) { room.fr = 0; this.round(room); },
  round(room) {
    if (++room.fr > Math.min(3, room.players.length)) return board(room, true);
    const faker = rnd(room.players).id, q = take(room, 'fake', FAKEQ, 1)[0];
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

// Trivia Murder Party: answer eerie trivia, survive original trials, and escape.
G.murder = {
  min: 3,
  start(room) {
    room.players.forEach(p => { p.score = 0; p.murderState = 'Alive'; p.rescueTokens = 1; });
    room.murder = {
      round: 0, roundLimit: 6, questions: shuffle(MURDER_QS).slice(0, 9),
      phase: null, escapeScores: {}, finalists: []
    };
    this.trivia(room);
  },
  roster(room, atRisk = new Set(), results = {}) {
    return room.players.map(p => ({
      id: p.id, name: p.name, av: p.av, score: p.score, status: p.murderState,
      tokens: p.rescueTokens, on: !!p.ws, done: room.done.has(p.id),
      atRisk: atRisk.has(p.id), result: results[p.id] || ''
    }));
  },
  watch(p, title, msg) {
    return { kind: 'murderWatch', title, msg, status: p.murderState, tokens: p.rescueTokens };
  },
  trivia(room) {
    const m = room.murder;
    const alive = room.players.filter(p => p.murderState === 'Alive');
    if (alive.length <= 1 || m.round >= m.roundLimit) return this.escape(room);
    const q = m.questions[m.round];
    const choices = shuffle(q.choices);
    m.round++;
    m.phase = 'trivia';
    m.triviaIds = new Set(alive.map(p => p.id));
    m.triviaAnswers = {};
    m.triviaQuestion = q.q;
    m.triviaChoices = choices;
    m.triviaCorrect = choices.indexOf(q.answer);
    setPhase(room, {
      accept: 'submit', secs: 25, need: new Set(alive.map(p => p.id)),
      hv: {
        screen: 'murder-trivia', kicker: `Round ${m.round} of ${m.roundLimit}`,
        title: 'Answer to stay alive', question: m.triviaQuestion, choices,
        players: this.roster(room)
      },
      pv: p => p.murderState === 'Alive'
        ? { kind: 'murderTrivia', kicker: `Round ${m.round} · ${m.roundLimit} rounds`, title: 'Choose your answer', question: m.triviaQuestion, choices, status: p.murderState, tokens: p.rescueTokens }
        : this.watch(p, 'You are a ghost', 'Watch the living players and wait for the final escape.'),
      cb: () => this.resolveTrivia(room)
    });
  },
  resolveTrivia(room) {
    const m = room.murder;
    const results = {};
    for (const id of m.triviaIds) {
      const p = room.players.find(x => x.id === id);
      if (!p) continue;
      if (m.triviaAnswers[id] === m.triviaCorrect) {
        p.score += 100;
        results[id] = 'Correct · +100';
      } else results[id] = 'Incorrect';
    }
    const alive = room.players.filter(p => p.murderState === 'Alive');
    if (alive.length <= 1) {
      setPhase(room, {
        secs: 4,
        hv: {
          screen: 'murder-reveal', kicker: `Round ${m.round} of ${m.roundLimit}`,
          title: 'The answer is revealed', question: m.triviaQuestion,
          choices: m.triviaChoices, correct: m.triviaCorrect,
          sub: 'Only one living player remains. The final escape begins next.',
          players: this.roster(room, new Set(), results)
        },
        cb: () => this.escape(room)
      });
      return;
    }
    const atRisk = new Set(shuffle(alive).sort((a, b) => a.score - b.score).slice(0, Math.ceil(alive.length / 2)).map(p => p.id));
    m.condemned = atRisk;
    setPhase(room, {
      secs: 5,
      hv: {
        screen: 'murder-reveal', kicker: `Round ${m.round} of ${m.roundLimit}`,
        title: 'The answer is revealed', question: m.triviaQuestion,
        choices: m.triviaChoices, correct: m.triviaCorrect,
        sub: 'The lowest-scoring living players face the Killing Floor.',
        players: this.roster(room, atRisk, results)
      },
      pv: p => this.watch(p, 'Answer revealed', atRisk.has(p.id) ? 'You are heading to the Killing Floor.' : 'The lowest-scoring players will face the Killing Floor.'),
      cb: () => this.killingFloor(room)
    });
  },
  killingFloor(room) {
    const m = room.murder;
    const condemned = [...m.condemned].filter(id => room.players.some(p => p.id === id && p.murderState === 'Alive'));
    if (!condemned.length) return this.afterFloor(room);
    let title, question, choices, correct;
    if (condemned.length === 1) {
      title = 'The Last Door';
      question = 'Only one door is safe. Choose before it locks.';
      choices = ['Door 1', 'Door 2', 'Door 3', 'Door 4'];
      correct = Math.floor(Math.random() * choices.length);
    } else {
      const symbols = ['🕯️', '🗝️', '🕷️', '🪞'];
      const repeated = rnd(symbols);
      const others = shuffle(symbols.filter(x => x !== repeated)).slice(0, 2);
      if (condemned.length <= 3) {
        title = 'The Echo Chamber';
        const sequence = shuffle([repeated, repeated, ...others]);
        question = `Which mark repeats in the echo? ${sequence.join('  ')}`;
        choices = shuffle([repeated, ...others]);
      } else {
        title = 'The Marked Crowd';
        const sequence = shuffle([repeated, repeated, repeated, ...others]);
        question = `Which mark appears three times? ${sequence.join('  ')}`;
        choices = shuffle([repeated, ...others]);
      }
      correct = choices.indexOf(repeated);
    }
    m.phase = 'floor';
    m.floorTitle = title;
    m.floorQuestion = question;
    m.floorChoices = choices;
    m.floorCorrect = correct;
    m.floorAnswers = {};
    m.condemned = new Set(condemned);
    setPhase(room, {
      accept: 'submit', secs: 25, need: new Set(condemned),
      hv: {
        screen: 'murder-floor', kicker: `Killing Floor · ${condemned.length} condemned`,
        title, question, choices, players: this.roster(room, m.condemned)
      },
      pv: p => m.condemned.has(p.id)
        ? { kind: 'murderFloor', kicker: `Killing Floor · 🛟 ${p.rescueTokens} rescue token${p.rescueTokens === 1 ? '' : 's'}`, title, question, choices, status: p.murderState, tokens: p.rescueTokens }
        : this.watch(p, 'The Killing Floor', p.murderState === 'Ghost' ? 'Watch from the shadows.' : 'You are safe this round. Watch the condemned players.'),
      cb: () => this.resolveFloor(room)
    });
  },
  resolveFloor(room) {
    const m = room.murder;
    const results = {};
    for (const id of m.condemned) {
      const p = room.players.find(x => x.id === id);
      if (!p) continue;
      if (m.floorAnswers[id] === m.floorCorrect) results[id] = 'Survived';
      else if (p.rescueTokens > 0) {
        p.rescueTokens--;
        results[id] = 'Rescue token spent · survived';
      } else {
        p.murderState = 'Ghost';
        results[id] = 'Became a ghost';
      }
    }
    setPhase(room, {
      secs: 5,
      hv: {
        screen: 'murder-floor-reveal', kicker: `Killing Floor · ${m.floorTitle}`,
        title: 'The floor claims its result', question: m.floorQuestion,
        choices: m.floorChoices, correct: m.floorCorrect,
        sub: 'A rescue token automatically saves its owner from one failed trial.',
        players: this.roster(room, new Set(), results)
      },
      cb: () => this.afterFloor(room)
    });
  },
  afterFloor(room) {
    const alive = room.players.filter(p => p.murderState === 'Alive');
    if (alive.length <= 1 || room.murder.round >= room.murder.roundLimit) return this.escape(room);
    this.trivia(room);
  },
  escape(room) {
    const m = room.murder;
    m.finalists = room.players.filter(p => p.murderState === 'Alive').map(p => p.id);
    if (!m.finalists.length) return this.finish(room);
    m.escapeScores = Object.fromEntries(m.finalists.map(id => [id, 0]));
    m.escapeRound = 0;
    this.escapeQuestion(room);
  },
  escapeQuestion(room) {
    const m = room.murder;
    if (m.escapeRound >= 3) return this.finish(room);
    const finalists = new Set(m.finalists.filter(id => room.players.some(p => p.id === id)));
    if (!finalists.size) return this.finish(room);
    const q = m.questions[6 + m.escapeRound];
    const choices = shuffle(q.choices);
    m.escapeRound++;
    m.phase = 'escape';
    m.escapeAnswers = {};
    m.escapeQuestionText = q.q;
    m.escapeChoices = choices;
    m.escapeCorrect = choices.indexOf(q.answer);
    setPhase(room, {
      accept: 'submit', secs: 20, need: finalists,
      hv: {
        screen: 'murder-escape', kicker: `Final Escape · Door ${m.escapeRound} of 3`,
        title: 'Find the way out', question: q.q, choices,
        players: this.roster(room)
      },
      pv: p => finalists.has(p.id)
        ? { kind: 'murderEscape', kicker: `Final Escape · Door ${m.escapeRound} of 3`, title: 'Choose the right answer', question: q.q, choices, status: p.murderState, tokens: p.rescueTokens }
        : this.watch(p, 'Final Escape', 'Only living players can try to leave.'),
      cb: () => this.resolveEscapeQuestion(room)
    });
  },
  resolveEscapeQuestion(room) {
    const m = room.murder;
    const results = {};
    for (const id of m.finalists) {
      const p = room.players.find(x => x.id === id);
      if (!p) continue;
      if (m.escapeAnswers[id] === m.escapeCorrect) {
        m.escapeScores[id]++;
        results[id] = 'Found the way · +1';
      } else results[id] = 'The path stays hidden';
    }
    setPhase(room, {
      secs: 3,
      hv: {
        screen: 'murder-escape-reveal', kicker: `Final Escape · Door ${m.escapeRound} of 3`,
        title: 'The route is revealed', question: m.escapeQuestionText,
        choices: m.escapeChoices, correct: m.escapeCorrect,
        sub: 'The most correct escape answers win; trivia points break ties.',
        players: this.roster(room, new Set(), results)
      },
      cb: () => this.escapeQuestion(room)
    });
  },
  finish(room) {
    const m = room.murder;
    const candidates = m.finalists.map(id => room.players.find(p => p.id === id)).filter(Boolean)
      .filter(p => m.escapeScores[p.id] > 0)
      .sort((a, b) => m.escapeScores[b.id] - m.escapeScores[a.id] || b.score - a.score);
    let winner = null;
    if (candidates.length) {
      const best = candidates[0];
      const tied = candidates.filter(p => m.escapeScores[p.id] === m.escapeScores[best.id] && p.score === best.score);
      winner = rnd(tied);
    }
    setPhase(room, {
      hv: {
        screen: 'board', final: true,
        winner: winner ? `${winner.name} escaped!` : 'The house wins — no one escaped!',
        players: room.players.map(p => ({ id: p.id, name: p.name, score: p.score, status: p.murderState, tokens: p.rescueTokens }))
      },
      pv: waitPv(winner ? `${winner.name} escaped!` : 'The house won. No one escaped.')
    });
  },
  submit(room, p, data) {
    const m = room.murder;
    if (!m || room.accept !== 'submit' || !Number.isInteger(data)) return 'Choose one of the answers shown.';
    let choices, answers;
    if (m.phase === 'trivia') { choices = m.triviaChoices; answers = m.triviaAnswers; }
    else if (m.phase === 'floor') { choices = m.floorChoices; answers = m.floorAnswers; }
    else if (m.phase === 'escape') { choices = m.escapeChoices; answers = m.escapeAnswers; }
    else return 'This round is not accepting an answer.';
    if (data < 0 || data >= choices.length) return 'Choose one of the answers shown.';
    answers[p.id] = data;
    return true;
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
