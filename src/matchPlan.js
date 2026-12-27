// Planning when a match is played: a live night that suits all four players,
// or turn-based whenever they like. Pure functions over `match.plan`; the
// Discord side is in src/planFlow.js.
//
// match.plan = {
//   createdAt, suggestAt,        ms; when to suggest turn-based if no date is set
//   suggested,                   that suggestion has been posted
//   votes: { userId: [ms] },     start times each player can make (a player with
//                                an empty list has answered: nothing suits)
//   extra: [ms],                 times players suggested themselves
//   turnVotes: [userId],         who asked to start turn-based
//   date,                        agreed start (ms) or null
//   reminded: { day, hour },     reminders already sent for `date`
//   started,                     null | 'turnbased' | 'live': whether a room is wanted
//   liveAt,                      when the current live night began (ms) or null
//   announced,                   last stage() the players were pinged about
//   messageId,                   the planning card
// }
// Matches from before planning existed have no plan and count as started.

const TIME_ZONE = 'Europe/London';
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SUGGEST_AFTER_MS = 3 * DAY;
const OPEN_BEFORE_MS = 15 * MINUTE; // the room opens this long before the agreed start
const NIGHT_LENGTH_MS = 12 * HOUR; // after this an unfinished live night is over
const DAYS_OFFERED = 7;
const EVENING_HOURS = [19, 20, 21];
const WEEKEND_HOURS = [14, ...EVENING_HOURS];
const MAX_OPTIONS = 25; // Discord's limit for a select menu
const MAX_EXTRA = 10;
const MAX_AHEAD_MS = 60 * DAY;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const wallFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
});

// The UK wall-clock time at `ms`, as if it were UTC.
function wallAsUtc(ms) {
  const p = Object.fromEntries(wallFormat.formatToParts(ms).map(x => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}

// Timestamp of a UK date and time. `day` may overflow the month.
function fromWall(year, month, day, hour, minute = 0) {
  const wall = Date.UTC(year, month, day, hour, minute);
  const guess = wall - (wallAsUtc(wall) - wall);
  return guess - (wallAsUtc(guess) - wall); // corrects the guess next to a clock change
}

// "Thu 31 Dec, 8pm"
function ukLabel(ms) {
  const d = new Date(wallAsUtc(ms));
  const day = WEEKDAYS[d.getUTCDay()];
  const month = MONTHS[d.getUTCMonth()];
  const cap = s => s[0].toUpperCase() + s.slice(1);
  const h = d.getUTCHours();
  const min = d.getUTCMinutes();
  return `${cap(day)} ${d.getUTCDate()} ${cap(month)}, ${h % 12 || 12}${min ? `:${String(min).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`;
}

function createPlan(now = Date.now()) {
  return {
    createdAt: now, suggestAt: now + SUGGEST_AFTER_MS, suggested: false,
    votes: {}, extra: [], turnVotes: [],
    date: null, reminded: {}, started: null, liveAt: null, announced: null, messageId: null,
  };
}

const isStarted = match => !match.plan || Boolean(match.plan.started);

// The match's Discord users (debug players can't answer, so nobody waits for them).
function playersOf(match) {
  const g = match.grouping;
  return [g.blue.spymaster, g.blue.guesser, g.red.spymaster, g.red.guesser].filter(id => /^\d+$/.test(String(id)));
}

// Times players can pick from: UK evenings (and weekend afternoons) over the
// next week plus the players' own suggestions, before the round ends.
function offeredSlots(plan, now = Date.now(), deadline = null) {
  const end = deadline && deadline > now ? deadline : Infinity;
  const fits = ms => ms > now && ms < end;
  const extra = plan.extra.filter(fits);
  const today = new Date(wallAsUtc(now));
  const standard = [];
  for (let i = 0; i < DAYS_OFFERED; i++) {
    const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i));
    const weekend = [0, 6].includes(day.getUTCDay());
    for (const hour of weekend ? WEEKEND_HOURS : EVENING_HOURS) {
      const ms = fromWall(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour);
      if (fits(ms) && !extra.includes(ms)) standard.push(ms);
    }
  }
  return [...extra, ...standard.slice(0, MAX_OPTIONS - extra.length)].sort((a, b) => a - b);
}

// How each picked time stands, best first: [{ slot, free, missing, waiting }].
// `missing` said it doesn't suit; `waiting` haven't answered at all.
function tally(match, now = Date.now(), deadline = null) {
  const { plan } = match;
  const players = playersOf(match);
  const end = deadline && deadline > now ? deadline : Infinity;
  const picked = new Set(players.flatMap(id => plan.votes[id] || []));
  return [...picked].filter(ms => ms > now && ms < end).map(slot => ({
    slot,
    free: players.filter(id => (plan.votes[id] || []).includes(slot)),
    missing: players.filter(id => plan.votes[id] && !plan.votes[id].includes(slot)),
    waiting: players.filter(id => !plan.votes[id]),
  })).sort((a, b) => b.free.length - a.free.length || a.slot - b.slot);
}

const agreedSlots = (match, now, deadline) => tally(match, now, deadline)
  .filter(t => t.free.length === playersOf(match).length).map(t => t.slot);

const unanswered = match => playersOf(match).filter(id => !match.plan.votes[id]);

// Where the planning stands: 'live' | 'scheduled' | 'agreed' | 'no_overlap' | 'waiting'.
function stage(match, now = Date.now(), deadline = null) {
  const { plan } = match;
  if (plan.liveAt) return 'live';
  if (plan.date) return 'scheduled';
  if (agreedSlots(match, now, deadline).length) return 'agreed';
  return unanswered(match).length ? 'waiting' : 'no_overlap';
}

// Players who must ask for turn-based: two at first, so one person can't skip
// the live option; any one of them once the match has gone too long without a date.
function turnVotesNeeded(match, now = Date.now()) {
  return now >= match.plan.createdAt + SUGGEST_AFTER_MS ? 1 : Math.min(2, playersOf(match).length);
}

function setDate(plan, date, now = Date.now()) {
  plan.date = date;
  // No point reminding people of something they agreed a moment ago.
  plan.reminded = { day: date - now <= DAY, hour: date - now <= HOUR };
}

function clearDate(plan, now = Date.now()) {
  plan.date = null;
  plan.reminded = {};
  plan.announced = null;
  plan.suggestAt = Math.max(plan.suggestAt, now + DAY);
}

function startTurnBased(plan) {
  if (!plan.started) plan.started = 'turnbased';
}

function startLive(plan, now = Date.now()) {
  plan.started = 'live';
  plan.liveAt = now;
  plan.date = plan.date || now;
}

// The night is over but the match isn't: carry on in the same room, or plan another.
function endNight(plan) {
  Object.assign(plan, {
    started: 'turnbased', liveAt: null, date: null, reminded: {}, votes: {}, extra: [], turnVotes: [], announced: null,
  });
}

// What is due now, if anything: 'open' | 'hour' | 'day' | 'end' | 'suggest'.
function dueAction(plan, now = Date.now()) {
  if (plan.liveAt) return now >= plan.liveAt + NIGHT_LENGTH_MS ? 'end' : null;
  if (plan.date) {
    if (now >= plan.date - OPEN_BEFORE_MS) return 'open';
    if (now >= plan.date - HOUR && !plan.reminded.hour) return 'hour';
    if (now >= plan.date - DAY && now < plan.date - HOUR && !plan.reminded.day) return 'day';
    return null;
  }
  return !plan.started && !plan.suggested && now >= plan.suggestAt ? 'suggest' : null;
}

// Until when the BGA bot shouldn't ping turns, or null: the players are together.
const quietUntil = plan => (plan && plan.liveAt ? plan.liveAt + NIGHT_LENGTH_MS : null);

// A time a player typed, UK time. Returns { slot } or { error }.
function parseCustomTime(dayText, timeText, now = Date.now(), deadline = null) {
  const time = String(timeText).trim().toLowerCase().match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/);
  if (!time || (!time[2] && !time[3])) return { error: "I couldn't read that time. Use something like `8pm`, `8:30pm` or `20:30`." };
  let hour = Number(time[1]);
  const minute = Number(time[2] || 0);
  if (minute > 59 || hour > 23 || (time[3] && (hour < 1 || hour > 12))) return { error: "That time doesn't exist. Use something like `8pm` or `20:30`." };
  if (time[3]) hour = (hour % 12) + (time[3] === 'pm' ? 12 : 0);

  const badDay = { error: "I couldn't read that day. Use something like `Thu`, `24 Dec` or `24/12`." };
  const today = new Date(wallAsUtc(now));
  const [y, m, d] = [today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()];
  const day = String(dayText).trim().toLowerCase();
  let slot;
  let match;
  if (day === 'today' || day === 'tonight') slot = fromWall(y, m, d, hour, minute);
  else if (day === 'tomorrow') slot = fromWall(y, m, d + 1, hour, minute);
  else if (/^[a-z]+$/.test(day)) {
    const full = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const weekday = day.length >= 3 ? full.findIndex(name => name.startsWith(day)) : -1;
    if (weekday < 0) return badDay;
    const ahead = (weekday - today.getUTCDay() + 7) % 7;
    slot = fromWall(y, m, d + ahead, hour, minute);
    if (slot <= now) slot = fromWall(y, m, d + ahead + 7, hour, minute);
  } else {
    let date;
    let month;
    let year;
    if ((match = day.match(/^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{4}))?$/))) [date, month, year] = [Number(match[1]), Number(match[2]) - 1, match[3]];
    else if ((match = day.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})(?:\s+(\d{4}))?$/))) [date, month, year] = [Number(match[1]), MONTHS.indexOf(match[2].slice(0, 3)), match[3]];
    else return badDay;
    const real = new Date(Date.UTC(year ? Number(year) : 2028, month, date)); // 2028 has a 29 Feb
    if (month < 0 || month > 11 || real.getUTCMonth() !== month || real.getUTCDate() !== date) return badDay;
    slot = fromWall(year ? Number(year) : y, month, date, hour, minute);
    if (!year && slot <= now) slot = fromWall(y + 1, month, date, hour, minute); // "3 Jan" in December
  }
  if (slot <= now) return { error: 'That time has already passed.' };
  if (deadline && deadline > now && slot >= deadline) return { error: `That's after the round ends (${ukLabel(deadline)} UK time).` };
  if (slot > now + MAX_AHEAD_MS) return { error: 'That date is too far ahead.' };
  return { slot };
}

module.exports = {
  MINUTE, HOUR, DAY, SUGGEST_AFTER_MS, OPEN_BEFORE_MS, NIGHT_LENGTH_MS, MAX_EXTRA,
  fromWall, ukLabel, createPlan, isStarted, playersOf, offeredSlots, tally, agreedSlots, unanswered, stage,
  turnVotesNeeded, setDate, clearDate, startTurnBased, startLive, endNight, dueAction, quietUntil, parseCustomTime,
};
