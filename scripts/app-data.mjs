#!/usr/bin/env node
// Собирает данные мини-приложения из grid.md, state.json и log/*.md
// и печатает ссылку вида <app_url>#d=<сжатые данные>.
// Данные живут только в части ссылки после #: браузер не отправляет её на сервер,
// поэтому хостинг приложения (GitHub Pages) их не видит.
//
//   node scripts/app-data.mjs             ссылка для кнопки меню бота
//   node scripts/app-data.mjs --local     ссылка на локальный app/index.html
//   node scripts/app-data.mjs --json      данные в JSON, для отладки
//   node scripts/app-data.mjs --max 4000  предел длины данных (по умолчанию 8000)
//   node scripts/app-data.mjs --demo      демо-данные из grid.example.md (JSON) → app/demo.json
//
// Без зависимостей, Node 18+.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const val = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const path = (p) => join(ROOT, p);
const read = (p) => readFileSync(path(p), 'utf8');
const readJson = (p, def) => (existsSync(path(p)) ? JSON.parse(read(p)) : def);

const CATS = ['внешнее', 'задача', 'я'];
const config = readJson('config.json', {});
const tz = config.timezone || 'UTC';
const isoDate = (date) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz }).format(date);
const addDays = (iso, n) => {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// ---------- grid.md ----------

export function parseGrid(text) {
  const grid = { goal: '', version: null, updated: null, why: '', limits: [], dirs: [] };
  const why = [];
  let section = null;
  let dir = null;
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    let m;
    if ((m = line.match(/^# Цель:\s*(.+)/))) { grid.goal = m[1].trim(); continue; }
    if ((m = line.match(/^version:\s*(\S+)/))) { grid.version = m[1]; continue; }
    if ((m = line.match(/^updated:\s*(\S+)/))) { grid.updated = m[1]; continue; }
    if ((m = line.match(/^## (\d+)\.\s*(.+)/))) {
      dir = { n: Number(m[1]), title: m[2].trim(), actions: [] };
      grid.dirs.push(dir);
      section = 'dir';
      continue;
    }
    if ((m = line.match(/^## (.+)/))) { section = m[1].trim().toLowerCase(); dir = null; continue; }
    if (section === 'dir' && (m = line.match(/^- (\d+\.\d+) \[([HMP])\]\s*(.+)/))) {
      const [text, ...fields] = m[3].split('|').map((s) => s.trim());
      const f = {};
      for (const field of fields) {
        const i = field.indexOf(':');
        if (i > 0) f[field.slice(0, i).trim()] = field.slice(i + 1).trim();
      }
      dir.actions.push({ id: m[1], t: m[2], text, f });
      continue;
    }
    if (section === 'зачем' && line.trim()) why.push(line.trim());
    if (section === 'ограничения' && (m = line.match(/^- (.+)/))) grid.limits.push(m[1].trim());
  }
  grid.why = why.join('\n');
  return grid;
}

// ---------- log/*.md ----------

const ITEM = /^- (\d+\.\d+) \[([HMP])\] (.+?) — (done|min|miss|none)(?: · (.+))?$/;
const unquote = (s) => s.trim().replace(/^«/, '').replace(/»$/, '');

function parseItem(body) {
  const m = body.match(ITEM);
  if (!m) return null;
  const item = { id: m[1], t: m[2], text: m[3], s: m[4] };
  let rest = m[5] || '';
  const reason = rest.match(/«(.*)»/);
  if (reason) {
    item.r = reason[1];
    rest = rest.replace(reason[0], '');
  }
  for (const part of rest.split('·').map((s) => s.trim()).filter(Boolean)) {
    if (part === 'тихо') item.q = 1;
    else if (CATS.includes(part)) item.c = part;
    else if (!item.r) item.r = part;
  }
  return item;
}

export function parseLogs(dir) {
  if (!existsSync(dir)) return [];
  const days = new Map();
  const day = (d) => {
    if (!days.has(d)) days.set(d, { d, items: [], notes: [] });
    return days.get(d);
  };
  const files = readdirSync(dir).filter((f) => /^\d{4}-\d{2}\.md$/.test(f)).sort();
  for (const file of files) {
    let cur = null;
    for (const raw of readFileSync(join(dir, file), 'utf8').split('\n')) {
      const line = raw.trim();
      let m;
      if ((m = line.match(/^## (\d{4}-\d{2}-\d{2})/))) { cur = day(m[1]); continue; }
      if (!cur) continue;
      let target = cur;
      let body = line;
      if ((m = line.match(/^- fix (\d{4}-\d{2}-\d{2}) · (.+)/))) {
        target = day(m[1]);
        body = '- ' + m[2];
      }
      const item = parseItem(body);
      if (item) {
        const i = target.items.findIndex((x) => x.id === item.id);
        if (i >= 0) target.items[i] = item;
        else target.items.push(item);
        continue;
      }
      if ((m = line.match(/^- note:\s*(.+)/))) cur.notes.push(unquote(m[1]));
    }
  }
  return [...days.values()].sort((a, b) => a.d.localeCompare(b.d));
}

// ---------- сборка ----------

function compactDays(days, grid) {
  const known = new Set(grid.dirs.flatMap((d) => d.actions.map((a) => a.id)));
  return days.map((d) => {
    const out = {
      d: d.d,
      i: d.items.map((it) => {
        const o = { id: it.id, s: it.s };
        if (it.q) o.q = 1;
        if (it.c) o.c = it.c;
        if (it.r) o.r = it.r;
        if (!known.has(it.id)) { o.x = it.text; o.t = it.t; }
        return o;
      }),
    };
    if (d.notes.length) out.n = d.notes;
    return out;
  });
}

const encode = (obj) =>
  'z' + deflateRawSync(Buffer.from(JSON.stringify(obj)), { level: 9 }).toString('base64url');

function fitToBudget(data, max) {
  let payload = encode(data);
  while (payload.length > max && data.days.length > 14) {
    data.days = data.days.slice(Math.max(1, Math.floor(data.days.length / 5)));
    payload = encode(data);
  }
  if (payload.length > max) {
    for (const d of data.days) {
      delete d.n;
      for (const i of d.i) delete i.r;
    }
    payload = encode(data);
  }
  if (payload.length > max) {
    // последняя ступень: только тексты действий, без минимумов, сроков и т. п.
    for (const dir of data.grid.dirs) for (const a of dir.actions) delete a.f;
    data.lite = true;
    payload = encode(data);
  }
  return payload;
}

// ---------- демо ----------

function demo() {
  const grid = parseGrid(read('grid.example.md'));
  let seed = 42;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const shuffle = (a) => {
    const b = [...a];
    for (let i = b.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [b[i], b[j]] = [b[j], b[i]];
    }
    return b;
  };
  const reasons = {
    'внешнее': ['срочный релиз, сидел до ночи', 'заболел', 'поездка к родителям'],
    'задача': ['слишком большая для вечера', 'непонятно, с чего начать', 'зал закрыт на ремонт'],
    'я': ['сел в 22:00 и решил, что поздно', 'залип в телефон', 'отложил на завтра'],
  };
  const notes = ['прод упал, весь день на созвонах', 'на этой неделе дедлайн по проекту', 'выспался, день лёгкий', 'вечером гости'];
  const choose = () => {
    let p = false;
    return shuffle(grid.dirs).slice(0, 3).map((d) => {
      const pool = p ? d.actions.filter((a) => a.t !== 'P') : d.actions;
      const a = pick(pool);
      if (a.t === 'P') p = true;
      return a;
    });
  };

  const gen = '2026-11-28';
  const days = [];
  for (let k = 62; k >= 0; k--) {
    const d = addDays(gen, -k);
    const items = choose().map((a) => {
      const r = rnd();
      const it = { id: a.id, t: a.t, text: a.text };
      if (r < 0.45) Object.assign(it, { s: 'done', q: 1 });
      else if (r < 0.62) it.s = 'done';
      else if (r < 0.8) it.s = 'min';
      else {
        const c = pick(['внешнее', 'задача', 'я', 'я']);
        Object.assign(it, { s: 'miss', c, r: pick(reasons[c]) });
      }
      return it;
    });
    days.push({ d, items, notes: rnd() < 0.15 ? [pick(notes)] : [] });
  }
  return {
    v: 1,
    gen,
    grid,
    plan: { date: addDays(gen, 1), tasks: choose().map((a) => ({ id: a.id, text: a.text })) },
    review: {
      date: '2026-11-22',
      text: 'Неделя: 16 из 21 · минимум 4 · пропуск 5 · без ответа 0.\nПропуски: я 3, задача 1, внешнее 1.\n3 из 3 пропусков «я» — задачи после 21:00.',
      pr: null,
    },
    days: compactDays(days, grid),
  };
}

// ---------- main ----------

if (has('--demo')) {
  process.stdout.write(JSON.stringify(demo()) + '\n');
  process.exit(0);
}

if (!existsSync(path('grid.md'))) {
  console.error('Нет grid.md — сначала пройди /interview');
  process.exit(1);
}

const grid = parseGrid(read('grid.md'));
const state = readJson('state.json', {});
const last = (state.plans || []).at(-1);
const data = {
  v: 1,
  gen: isoDate(new Date()),
  grid,
  plan: last ? { date: last.date, tasks: last.tasks || [] } : null,
  review: state.review || null,
  days: compactDays(parseLogs(path('log')), grid),
};

if (has('--json')) {
  console.log(JSON.stringify(data, null, 2));
  process.exit(0);
}

const max = Number(val('--max', config.app_max || 8000));
const payload = fitToBudget(data, max);
console.error(`дней: ${data.days.length} · длина данных: ${payload.length}`);
if (payload.length > max) console.error(`внимание: данные длиннее --max ${max}`);

const base = has('--local') ? pathToFileURL(path('app/index.html')).href : config.app_url;
if (!base || base.includes('<')) {
  console.error('Заполни app_url в config.json (это делает /setup)');
  process.exit(1);
}
console.log(`${base}#d=${payload}`);
