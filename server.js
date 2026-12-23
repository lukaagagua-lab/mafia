// Сервер «Мафии». Без сторонних библиотек: node server.js
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const TIMES = { night: 45, day: 120, vote: 45 };
const MIN = 4, MAX = 10, MAX_ROOMS = 200;
const ROLES = {
  civ: ["Мирный житель", "Ищите мафию обсуждением и голосованием."],
  mafia: ["Мафия", "Ночью вместе со своими выбираете жертву."],
  don: ["Дон мафии", "Выбираете жертву и ищете шерифа. При равенстве решает ваш голос."],
  sheriff: ["Шериф", "Ночью проверяете, мафия ли игрок."],
  doctor: ["Доктор", "Спасаете одного игрока. Нельзя одного и того же две ночи подряд."],
  lover: ["Любовница", "Отменяете ночное действие игрока. Нельзя одного и того же две ночи подряд."],
  maniac: ["Маньяк", "Играете один. Убиваете каждую ночь и должны остаться последним."],
};
const TITLES = { kill: "Кого убить?", don: "Где шериф?", check: "Кого проверить?", heal: "Кого лечить?", block: "Кого отвлечь?" };
const rooms = new Map();
const BOT_NAMES = ["Вася", "Гена", "Зина", "Боб", "Жора", "Люся", "Толик", "Нюра", "Федя", "Клава"];
const pickOne = (a) => a[crypto.randomInt(a.length)];

class Fail extends Error {}
const shuffle = (a) => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const isMaf = (p) => p.role === "mafia" || p.role === "don";
const alive = (r) => r.players.filter((p) => p.alive);
const byId = (r, id) => r.players.find((p) => p.id === id);
const clean = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

function deck(n, withRoles) {
  const m = n <= 6 ? 1 : n <= 8 ? 2 : 3;
  const d = Array(m).fill("mafia");
  if (withRoles) {
    if (m > 1) d[0] = "don";
    d.push("sheriff");
    if (n >= 5) d.push("doctor");
    if (n >= 7) d.push("lover");
    if (n >= 8) d.push("maniac");
  }
  while (d.length < n) d.push("civ");
  return shuffle(d);
}

function begin(r, phase, now = Date.now()) {
  r.phase = phase;
  r.until = TIMES[phase] ? now + TIMES[phase] * 1000 : 0;
  r.acts = new Map();
  r.votes = new Map();
  // боты «думают» несколько секунд, чтобы фаза не пролетала мгновенно
  r.players.forEach((p) => { if (p.bot) p.botAt = now + crypto.randomInt(3000, phase === "vote" ? 20000 : 12000); });
}

function start(r) {
  if (r.players.length < MIN) throw new Fail(`Нужно минимум ${MIN} игрока.`);
  shuffle(r.players); // порядок в списке ничего не говорит о ролях
  const d = deck(r.players.length, r.withRoles);
  r.players.forEach((p, i) => Object.assign(p, { role: d[i], alive: true, last: 0, notes: [], known: [], sus: {}, order: 0, target: 0 }));
  r.day = 0;
  r.chat = [];
  r.queue = [];
  r.jailed = null;
  r.morning = null;
  r.news = "Роли розданы. Город засыпает.";
  begin(r, "night");
  planNight(r);
}

function needs(r, p) {
  if (r.phase !== "night" || !p.alive) return [];
  return { mafia: ["kill"], don: ["kill", "don"], sheriff: ["check"], doctor: ["heal"], lover: ["block"], maniac: ["kill"] }[p.role] || [];
}

function targets(r, p, kind) {
  return alive(r).filter((t) => {
    if ((kind === "heal" || kind === "block") && t.id === p.last) return false;
    if (kind !== "heal" && t.id === p.id) return false;
    if ((kind === "kill" || kind === "don") && isMaf(p) && isMaf(t)) return false;
    return true;
  }).map((t) => t.id);
}

function complete(r) {
  if (r.phase === "night") {
    const done = alive(r).every((p) => needs(r, p).every((k) => r.acts.get(p.id)?.[k] !== undefined || !targets(r, p, k).length));
    if (done) advance(r);
  } else if (r.phase === "vote") {
    if (alive(r).every((p) => r.votes.has(p.id))) advance(r);
  }
}

function advance(r) {
  if (r.phase === "night") endNight(r);
  else if (r.phase === "day") {
    r.news = "Голосование: кого посадить?";
    begin(r, "vote");
  } else if (r.phase === "vote") endVote(r);
}

const describe = (r, p) => (r.reveal ? `${p.nick} (${ROLES[p.role][0]})` : p.nick);

function endNight(r) {
  r.day++;
  const find = (role) => alive(r).find((p) => p.role === role);
  const act = (p, k) => r.acts.get(p.id)?.[k];
  const lover = find("lover"), doctor = find("doctor");
  let blocked = 0, healed = 0;
  if (lover) blocked = lover.last = act(lover, "block") || 0;
  if (doctor) healed = doctor.last = doctor.id === blocked ? 0 : act(doctor, "heal") || 0;

  const count = new Map(), shots = [];
  let donPick = 0;
  for (const p of alive(r)) {
    if (p.id === blocked) {
      if (needs(r, p).length) p.notes.push(`Ночь ${r.day}: вам помешали, действие не сработало.`);
      continue;
    }
    const kill = act(p, "kill");
    if (kill !== undefined) {
      if (isMaf(p)) {
        count.set(kill, (count.get(kill) || 0) + 1);
        if (p.role === "don") donPick = kill;
      } else shots.push(kill);
    }
    const check = act(p, "check");
    if (check !== undefined && isMaf(byId(r, check))) p.known.push(check);
    if (check !== undefined) p.notes.push(`Ночь ${r.day}: ${byId(r, check).nick} — ${isMaf(byId(r, check)) ? "МАФИЯ" : "не мафия"}.`);
    const don = act(p, "don");
    if (don !== undefined) p.notes.push(`Ночь ${r.day}: ${byId(r, don).nick} — ${byId(r, don).role === "sheriff" ? "ШЕРИФ" : "не шериф"}.`);
  }
  if (count.size) {
    const best = Math.max(...count.values());
    const top = [...count.keys()].filter((t) => count.get(t) === best);
    shots.push(top.includes(donPick) ? donPick : top[crypto.randomInt(top.length)]);
  }
  const dead = [...new Set(shots)].filter((id) => id !== healed).map((id) => byId(r, id));
  dead.forEach((p) => (p.alive = false));
  r.news = dead.length
    ? `Утро ${r.day}. Погибли: ${dead.map((p) => describe(r, p)).join(", ")}.`
    : `Утро ${r.day}. Этой ночью никто не погиб.`;
  r.morning = { n: ++r.seqEvent, dead: dead.length > 0 };
  begin(r, "day");
  checkWin(r);
  if (r.phase === "day") planDay(r);
}

function endVote(r) {
  const count = new Map(), lines = [];
  for (const [from, to] of r.votes) {
    if (to) count.set(to, (count.get(to) || 0) + 1);
    lines.push(`${byId(r, from).nick} → ${to ? byId(r, to).nick : "никого"}`);
  }
  const skip = [...r.votes.values()].filter((v) => v === 0).length;
  const best = Math.max(0, ...count.values());
  const top = [...count.keys()].filter((t) => count.get(t) === best);
  const out = top.length === 1 && best > skip ? byId(r, top[0]) : null;
  if (out) {
    out.alive = false;
    r.jailed = { n: ++r.seqEvent, nick: out.nick, role: r.reveal ? ROLES[out.role][0] : "" };
  }
  learn(r, out);
  r.news = out ? `Город посадил: ${describe(r, out)}.` : "Город никого не посадил.";
  if (lines.length) r.news += "\nГолоса: " + lines.join(", ");
  begin(r, "night");
  checkWin(r);
  if (r.phase === "night") planNight(r);
}

function checkWin(r) {
  if (r.phase === "lobby" || r.phase === "end") return;
  const a = alive(r);
  const maf = a.filter(isMaf).length;
  const maniac = a.some((p) => p.role === "maniac");
  let w = "";
  if (!a.length) w = "Ничья: никто не выжил.";
  else if (maniac && a.length <= 2) w = "Победил маньяк!";
  else if (!maf && !maniac) w = "Победили мирные жители!";
  else if (!maniac && maf >= a.length - maf) w = "Победила мафия!";
  if (w) {
    r.news += "\n\n" + w;
    begin(r, "end");
  }
}

// Личный снимок комнаты: игрок получает только то, что ему можно знать.
function view(r, me, now = Date.now()) {
  const inGame = r.phase !== "lobby";
  const players = r.players.map((p) => {
    const known = inGame && (p === me || r.phase === "end" || (!p.alive && r.reveal) || (isMaf(me) && isMaf(p)));
    const pick = r.phase === "night" && isMaf(me) && isMaf(p) && p !== me ? r.acts.get(p.id)?.kill : undefined;
    return {
      id: p.id, nick: p.nick, alive: p.alive, host: p.id === r.host, bot: Boolean(p.bot),
      online: p.bot || now - p.seen < 15000,
      role: known ? ROLES[p.role][0] : "",
      aim: pick ? byId(r, pick).nick : "",
    };
  });
  const choices = needs(r, me).map((k) => ({ kind: k, title: TITLES[k], targets: targets(r, me, k), chosen: r.acts.get(me.id)?.[k] ?? -1 }));
  if (r.phase === "vote" && me.alive) {
    choices.push({ kind: "vote", title: "Ваш голос", targets: [...alive(r).filter((p) => p !== me).map((p) => p.id), 0], chosen: r.votes.get(me.id) ?? -1 });
  }
  return {
    jailed: r.jailed, morning: r.morning,
    room: r.code, phase: r.phase, day: r.day, news: r.news,
    left: r.until ? Math.max(0, Math.ceil((r.until - now) / 1000)) : 0,
    me: me.id, host: me.id === r.host, alive: me.alive, mafia: inGame && isMaf(me),
    role: inGame ? ROLES[me.role][0] : "", hint: inGame ? ROLES[me.role][1] : "",
    notes: me.notes, players, choices,
    withRoles: r.withRoles, reveal: r.reveal, open: r.open,
    chat: r.chat.filter((m) => !m.to || m.to.includes(me.id)).slice(-40).map((m) => m.text),
  };
}

function act(r, me, kind, target) {
  if (r.phase === "night" && needs(r, me).includes(kind) && targets(r, me, kind).includes(target)) {
    r.acts.set(me.id, { ...r.acts.get(me.id), [kind]: target });
    complete(r);
  } else if (r.phase === "vote" && kind === "vote" && me.alive && (target === 0 || (target !== me.id && byId(r, target)?.alive))) {
    r.votes.set(me.id, target);
    complete(r);
  }
}

function botVote(r, p) {
  const ids = suspects(r, p).map((t) => t.id);
  if (!ids.length) return 0;
  const known = p.known.find((id) => ids.includes(id));
  if (known) return known;
  const lead = [...r.votes]
    .filter(([from, to]) => ids.includes(to) && (!isMaf(p) || isMaf(byId(r, from))))
    .map(([, to]) => to);
  if (lead.length > 1 && crypto.randomInt(100) < 45) return pickOne(lead);
  return ids.includes(p.target) ? p.target : suspect(r, p).id;
}

// Ход бота. Бот знает только то, что знал бы игрок с его ролью.
function botMove(r, p, now) {
  if (!p.alive || now < p.botAt) return;
  if (r.phase === "vote") {
    if (!r.votes.has(p.id)) act(r, p, "vote", botVote(r, p));
    return;
  }
  const phase = r.phase, day = r.day;
  for (const kind of needs(r, p)) {
    if (r.phase !== phase || r.day !== day) return;
    if (r.acts.get(p.id)?.[kind] !== undefined) continue;
    const options = targets(r, p, kind);
    if (!options.length) continue;
    let choice = pickOne(options);
    if (kind === "kill" && isMaf(p)) {
      const mates = alive(r).filter((m) => m !== p && isMaf(m));
      const aim = mates.map((m) => r.acts.get(m.id)?.kill).find((t) => options.includes(t));
      // даём живым напарникам выбрать первыми
      if (aim === undefined && options.includes(p.order)) choice = p.order;
      else if (aim === undefined && mates.some((m) => !m.bot) && r.until - now > 10000) return;
      if (aim !== undefined) choice = aim;
    }
    act(r, p, kind, choice);
  }
}

function addBot(r) {
  const used = r.players.map((p) => p.nick);
  const free = BOT_NAMES.map((n) => "🤖 " + n).filter((n) => !used.includes(n));
  const p = addPlayer(r, pickOne(free));
  Object.assign(p, { bot: true, token: "", known: [], sus: {}, botAt: 0 });
}

// ---------- что боты думают и говорят ----------
const PHRASES = {
  accuse: ["Мне кажется, {n} что-то скрывает.", "Я бы проверил(а) игрока {n}.", "{n} ведёт себя подозрительно.", "Мой голос сегодня за {n}.", "{n}, где ты был(а) этой ночью?"],
  sure: ["{n} — мафия, я уверен(а). Голосуем!", "Поверьте мне: {n} из мафии.", "Не сомневайтесь, сажаем игрока {n}."],
  defend: ["Это не я! Лучше присмотритесь к игроку {n}.", "Я мирный житель! {n}, зачем ты на меня давишь?", "Ошибаетесь. Мне подозрителен(на) {n}."],
  agree: ["Согласен(на), {n} странный(ая).", "Да, я тоже думаю на игрока {n}.", "Возможно. Приглядимся к игроку {n}."],
  doubt: ["Не уверен(а) насчёт игрока {n}.", "А доказательства против игрока {n} есть?"],
  quiet: ["Пока никого не подозреваю.", "Надо подумать…", "Давайте не будем спешить."],
};
const nameOf = (p) => p.nick.replace("🤖 ", "");
const phrase = (kind, t) => pickOne(PHRASES[kind]).replace("{n}", t ? nameOf(t) : "");

// имя в тексте с учётом окончаний: «Вася», «Васю», «Васе»
function mentions(text, p) {
  const n = nameOf(p).toLowerCase();
  const stem = (n.length > 2 ? n.slice(0, -1) : n).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-zа-яё0-9])${stem}[a-zа-яё]{0,2}($|[^a-zа-яё0-9])`, "i").test(text);
}

function suspects(r, p) {
  return alive(r).filter((t) => t !== p && !(isMaf(p) && isMaf(t)));
}

function suspect(r, p) {
  const c = suspects(r, p);
  const known = c.find((t) => p.known.includes(t.id));
  if (known) return known;
  const score = new Map(c.map((t) => [t, (p.sus[t.id] || 0) + crypto.randomInt(150) / 100]));
  return c.sort((a, b) => score.get(b) - score.get(a))[0];
}

function queue(r, p, text, delay) {
  if (r.queue.length < 30) r.queue.push({ at: Date.now() + delay, id: p.id, text, phase: r.phase, day: r.day });
}

function planDay(r) {
  for (const p of alive(r).filter((p) => p.bot)) {
    const t = suspect(r, p);
    if (!t) continue;
    p.target = t.id;
    const sure = p.known.includes(t.id);
    if (sure || crypto.randomInt(100) < 75) {
      const kind = sure ? "sure" : crypto.randomInt(100) < 80 ? "accuse" : "quiet";
      queue(r, p, phrase(kind, t), crypto.randomInt(3000, 45000));
    }
  }
}

function planNight(r) {
  const bot = alive(r).find((p) => p.bot && isMaf(p));
  if (!bot || !alive(r).some((p) => isMaf(p) && !p.bot)) return;
  const t = suspect(r, bot);
  if (t) queue(r, bot, `Предлагаю убрать: ${nameOf(t)}. Что скажете?`, crypto.randomInt(2000, 5000));
}

// реакция ботов на сообщение живого игрока
function hear(r, from, text) {
  const bots = r.players.filter((p) => p.bot && (p.alive || r.phase === "lobby"));
  if (!bots.length) return;
  const later = () => crypto.randomInt(2000, 6000);
  if (r.phase === "lobby" || r.phase === "end") {
    if (/привет|здаров|хай|ку\b/i.test(text)) queue(r, pickOne(bots), pickOne(["Привет!", "Всем привет 👋", "Ну что, играем?"]), later());
    return;
  }
  if (!from.alive) return;
  const named = alive(r).filter((p) => p !== from && mentions(text, p));
  if (r.phase === "night") {
    const t = named.find((p) => !isMaf(p));
    const mates = bots.filter(isMaf);
    if (!t || !isMaf(from) || !mates.length) return;
    mates.forEach((b) => (b.order = t.id));
    queue(r, mates[0], `Принято, ${nameOf(t)}.`, later());
    return;
  }
  if (r.phase !== "day" && r.phase !== "vote") return;
  let replies = 0;
  for (const b of bots) {
    if (named.includes(b)) {
      b.sus[from.id] = (b.sus[from.id] || 0) + 1;
      b.target = suspect(r, b)?.id;
      const t = byId(r, b.target);
      if (t) { queue(r, b, phrase("defend", t), later()); replies++; }
      continue;
    }
    const t = named.find((p) => suspects(r, b).includes(p));
    if (!t) continue;
    b.sus[t.id] = (b.sus[t.id] || 0) + 0.8;
    const agrees = !b.known.includes(b.target) && crypto.randomInt(100) < 50;
    if (agrees) b.target = t.id;
    if (replies < 2 && crypto.randomInt(100) < 50) { queue(r, b, phrase(agrees ? "agree" : "doubt", t), later()); replies++; }
  }
  if (!named.length && /кто|думаете|подозрева/i.test(text)) {
    const b = pickOne(bots);
    const t = byId(r, b.target);
    if (t?.alive) queue(r, b, phrase("accuse", t), later());
  }
}

// боты запоминают, кто как голосовал
function learn(r, out) {
  for (const b of r.players.filter((p) => p.bot)) {
    for (const [from, to] of r.votes) {
      if (to === b.id) b.sus[from] = (b.sus[from] || 0) + 1;
      if (out && r.reveal && to === out.id) b.sus[from] = (b.sus[from] || 0) + (isMaf(out) ? -1 : 0.7);
    }
  }
}

function say(r, me, raw) {
  const text = clean(raw, 200);
  if (!text) return;
  let to = null, tag = "";
  if (r.phase !== "lobby" && r.phase !== "end") {
    if (!me.alive) {
      to = r.players.filter((p) => !p.alive).map((p) => p.id);
      tag = "[выбывшие] ";
    } else if (r.phase === "night") {
      if (!isMaf(me)) throw new Fail("Ночью город спит.");
      to = r.players.filter(isMaf).map((p) => p.id);
      tag = "[мафия] ";
    }
  }
  r.chat.push({ text: `${tag}${me.nick}: ${text}`, to });
  if (r.chat.length > 200) r.chat.shift();
  if (!me.bot) hear(r, me, text);
}

function addPlayer(r, rawNick) {
  if (r.phase !== "lobby") throw new Fail("Игра в этой комнате уже идёт.");
  if (r.players.length >= MAX) throw new Fail("Комната заполнена.");
  const nick = clean(rawNick, 16);
  if (!nick) throw new Fail("Введите имя.");
  let unique = nick;
  for (let i = 2; r.players.some((p) => p.nick === unique); i++) unique = `${nick} ${i}`;
  const p = { id: ++r.seq, token: crypto.randomUUID(), nick: unique, role: "civ", alive: true, last: 0, notes: [], seen: Date.now() };
  r.players.push(p);
  return p;
}

function leave(r, me) {
  if (r.phase === "lobby" || r.phase === "end") {
    r.players = r.players.filter((p) => p !== me);
  } else {
    me.token = "";
    me.seen = 0;
    if (me.alive) {
      me.alive = false;
      r.acts.delete(me.id);
      r.votes.delete(me.id);
      r.news += `\n${me.nick} вышел из игры.`;
      checkWin(r);
      complete(r);
    }
  }
  if (!r.players.some((p) => p.token)) rooms.delete(r.code);
  else if (r.host === me.id) r.host = r.players.find((p) => p.token).id;
}

function handle(q) {
  if (q.op === "list") {
    return { rooms: [...rooms.values()].filter((r) => r.open && r.phase === "lobby" && r.players.length < MAX)
      .map((r) => ({ code: r.code, host: byId(r, r.host)?.nick || "", count: r.players.length })) };
  }
  if (q.op === "create") {
    if (rooms.size >= MAX_ROOMS) throw new Fail("Сервер занят, попробуйте позже.");
    let code;
    do code = String(crypto.randomInt(1000, 10000)); while (rooms.has(code));
    const r = { code, players: [], seq: 0, phase: "lobby", day: 0, news: "", until: 0, queue: [], seqEvent: 0, jailed: null, morning: null, withRoles: true, reveal: true, open: q.open === true, chat: [], acts: new Map(), votes: new Map() };
    const p = addPlayer(r, q.nick);
    r.host = p.id;
    rooms.set(code, r);
    return { token: p.token, room: code };
  }
  const r = rooms.get(String(q.room));
  if (!r) throw new Fail("Комната не найдена.");
  if (q.op === "join") return { token: addPlayer(r, q.nick).token, room: r.code };

  const me = r.players.find((p) => p.token && p.token === q.token);
  if (!me) throw new Fail("Вы не в этой комнате.");
  me.seen = Date.now();
  const host = () => { if (me.id !== r.host) throw new Fail("Это может только хост."); };
  switch (q.op) {
    case "state": break;
    case "addbot": host(); addBot(r); break;
    case "delbot": {
      host();
      const i = r.players.map((p) => Boolean(p.bot)).lastIndexOf(true);
      if (r.phase === "lobby" && i >= 0) r.players.splice(i, 1);
      break;
    }
    case "settings":
      host();
      if (r.phase === "lobby") { r.withRoles = q.withRoles === true; r.reveal = q.reveal === true; }
      break;
    case "start": host(); if (r.phase === "lobby" || r.phase === "end") start(r); break;
    case "lobby":
      host();
      if (r.phase === "end") {
        r.players = r.players.filter((p) => p.token || p.bot);
        r.players.forEach((p) => Object.assign(p, { alive: true, notes: [] }));
        r.news = "";
        r.queue = [];
        r.jailed = r.morning = null;
        begin(r, "lobby");
      }
      break;
    case "skip": host(); if (q.phase === r.phase && q.day === r.day) advance(r); break;
    case "act":
      // phase и day защищают от опоздавшего нажатия из прошлой фазы
      if (q.phase !== r.phase || q.day !== r.day) break;
      act(r, me, q.kind, q.target);
      break;
    case "say": say(r, me, q.text); break;
    case "leave": leave(r, me); return { gone: true };
    default: throw new Fail("Неизвестная команда.");
  }
  return view(r, me);
}

function tick(now = Date.now()) {
  for (const r of rooms.values()) {
    if (r.phase === "lobby") r.players = r.players.filter((p) => p.bot || now - p.seen < 5 * 60000);
    if (!r.players.some((p) => !p.bot && now - p.seen < 30 * 60000)) { rooms.delete(r.code); continue; }
    const host = byId(r, r.host);
    if (!host || now - host.seen > 30000) {
      const next = r.players.find((p) => p.token && now - p.seen < 15000);
      if (next) r.host = next.id;
    }
    const due = r.queue.filter((m) => now >= m.at);
    r.queue = r.queue.filter((m) => now < m.at);
    for (const m of due) {
      const bot = byId(r, m.id);
      if (!bot || m.phase !== r.phase || m.day !== r.day) continue;
      if (bot.alive || r.phase === "lobby") say(r, bot, m.text);
    }
    const phase = r.phase, day = r.day;
    if (phase === "night" || phase === "vote") {
      for (const p of r.players) {
        if (r.phase !== phase || r.day !== day) break;
        if (p.bot) botMove(r, p, now);
      }
    }
    if (r.until && now >= r.until) advance(r);
  }
}

const server = http.createServer((req, res) => {
  const send = (code, type, body) => {
    res.writeHead(code, { "Content-Type": type + "; charset=utf-8", "Cache-Control": "no-store" });
    res.end(body);
  };
  if (req.method === "GET" && req.url.split("?")[0] === "/") {
    return send(200, "text/html", fs.readFileSync(path.join(__dirname, "index.html")));
  }
  if (req.method !== "POST" || req.url !== "/api") return send(404, "text/plain", "Не найдено");
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 4000) req.destroy();
  });
  req.on("end", () => {
    try {
      send(200, "application/json", JSON.stringify(handle(JSON.parse(body) || {})));
    } catch (e) {
      if (!(e instanceof Fail) && !(e instanceof SyntaxError)) console.error(e);
      send(400, "application/json", JSON.stringify({ error: e instanceof Fail ? e.message : "Ошибка запроса." }));
    }
  });
});

if (require.main === module) {
  setInterval(tick, 500);
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log(`Мафия запущена: http://localhost:${port}`));
}
module.exports = { server, handle, tick, rooms };
