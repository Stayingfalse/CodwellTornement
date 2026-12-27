const test = require('node:test');
const assert = require('node:assert/strict');
const mp = require('../src/matchPlan');
const cards = require('../src/cards');
const { createPlanFlow } = require('../src/planFlow');

const [A, B, C, D] = ['101', '102', '103', '104'];
const NOW = Date.parse('2026-12-28T12:00:00Z'); // a Monday, UK winter time
const THU_8PM = Date.parse('2026-12-31T20:00:00Z');
const FRI_8PM = Date.parse('2027-01-01T20:00:00Z');
const DEADLINE = NOW + 14 * mp.DAY;

const newMatch = () => ({
  matchNumber: 1, threadId: 't1', grouping: { blue: { spymaster: A, guesser: B }, red: { spymaster: C, guesser: D } }, plan: mp.createPlan(NOW),
});

// ── Rules ──────────────────────────────────────────────────────────────────

test('UK times follow the clock changes', () => {
  assert.equal(mp.fromWall(2027, 0, 5, 20), Date.parse('2027-01-05T20:00:00Z'));
  assert.equal(mp.fromWall(2027, 6, 5, 20), Date.parse('2027-07-05T19:00:00Z'));
  assert.equal(mp.fromWall(2027, 2, 28, 19), Date.parse('2027-03-28T18:00:00Z')); // the day BST starts
  assert.equal(mp.fromWall(2027, 9, 31, 2), Date.parse('2027-10-31T02:00:00Z')); // just after it ends
  assert.equal(mp.ukLabel(Date.parse('2027-07-05T19:30:00Z')), 'Mon 5 Jul, 8:30pm');
});

test('a week of evenings and weekend afternoons is offered, within the round', () => {
  const plan = mp.createPlan(NOW);
  const slots = mp.offeredSlots(plan, NOW, DEADLINE);
  assert.equal(slots.length, 23);
  assert.deepEqual(slots.slice(0, 3).map(mp.ukLabel), ['Mon 28 Dec, 7pm', 'Mon 28 Dec, 8pm', 'Mon 28 Dec, 9pm']);
  assert.ok(slots.map(mp.ukLabel).includes('Sat 2 Jan, 2pm'));
  assert.equal(mp.offeredSlots(plan, Date.parse('2026-12-28T20:30:00Z'), DEADLINE)[0], Date.parse('2026-12-28T21:00:00Z'));
  assert.ok(mp.offeredSlots(plan, NOW, THU_8PM).every(s => s < THU_8PM));
  assert.equal(mp.offeredSlots(plan, NOW, NOW - 1).length, 23); // an expired round can still be played
  plan.extra = Array.from({ length: mp.MAX_EXTRA }, (_, i) => NOW + (i + 1) * mp.HOUR + 1);
  const full = mp.offeredSlots(plan, NOW, DEADLINE);
  assert.equal(full.length, 25);
  assert.ok(plan.extra.every(s => full.includes(s)));
});

test('typed times are read as UK time', () => {
  const at = (day, time) => mp.parseCustomTime(day, time, NOW, NOW + 50 * mp.DAY).slot;
  assert.equal(at('Thu', '8pm'), THU_8PM);
  assert.equal(at('thursday', '20:00'), THU_8PM);
  assert.equal(at('31/12', '8.00 PM'), THU_8PM);
  assert.equal(at('31st December', '8pm'), THU_8PM);
  assert.equal(at('1 Jan', '8pm'), FRI_8PM); // next year, as it's December
  assert.equal(at('today', '8:30pm'), Date.parse('2026-12-28T20:30:00Z'));
  assert.equal(at('tomorrow', '12am'), Date.parse('2026-12-29T00:00:00Z'));
  assert.equal(at('mon', '10am'), Date.parse('2027-01-04T10:00:00Z')); // already past today
  for (const [day, time] of [['Thu', '8'], ['Thu', '25:00'], ['Thu', '13pm'], ['someday', '8pm'], ['31/2', '8pm'], ['5/13', '8pm'], ['today', '10am'], ['1/1/2020', '8pm']]) {
    assert.ok(mp.parseCustomTime(day, time, NOW, DEADLINE).error, `${day} ${time}`);
  }
  assert.match(mp.parseCustomTime('Fri', '8pm', NOW, THU_8PM).error, /after the round ends/);
});

test('reminders fall due once each, and not right after agreeing', () => {
  const plan = mp.createPlan(NOW);
  mp.setDate(plan, THU_8PM, NOW);
  const due = (before) => mp.dueAction(plan, THU_8PM - before);
  assert.equal(due(25 * mp.HOUR), null);
  assert.equal(due(23 * mp.HOUR), 'day');
  assert.equal(due(50 * mp.MINUTE), 'hour');
  assert.equal(due(15 * mp.MINUTE), 'open');
  mp.setDate(plan, THU_8PM, THU_8PM - 5 * mp.HOUR);
  assert.equal(due(4 * mp.HOUR), null);
  assert.equal(due(30 * mp.MINUTE), 'hour');
});

test('matches from before planning existed count as started', () => {
  assert.equal(mp.isStarted({}), true);
  assert.equal(mp.isStarted(newMatch()), false);
  assert.equal(mp.quietUntil(undefined), null);
});

// ── Discord flow, with a fake thread ───────────────────────────────────────

function setup({ autoTables = true } = {}) {
  const env = { now: NOW, match: newMatch(), sent: [], rooms: 0, room: false, saves: 0, replies: [] };
  let nextId = 1;
  const thread = {
    send: async (payload) => {
      const message = { id: String(nextId++), payload, deleted: false, edit: async (p) => { message.payload = p; }, delete: async () => { message.deleted = true; } };
      env.sent.push(message);
      return message;
    },
    messages: { fetch: async (id) => env.sent.find(m => m.id === id && !m.deleted) || Promise.reject(new Error('gone')) },
  };
  env.flow = createPlanFlow({
    matches: () => [env.match], save: async () => { env.saves++; }, deadline: () => DEADLINE, getThread: async () => thread,
    nameOf: id => `P${id}`, isAdmin: i => i.user.id === '999', autoTables, hasRoom: () => env.room, openRoom: async () => { env.rooms++; }, clock: () => env.now,
  });
  env.press = async (user, customId, extra = {}) => {
    const answer = kind => async (p) => { env.replies.push({ kind, user, p }); };
    await env.flow.handle({
      customId, user: { id: user }, channelId: 't1', reply: answer('reply'), update: answer('update'), deferUpdate: answer('defer'), showModal: answer('modal'), ...extra,
    });
    return env.replies[env.replies.length - 1].p;
  };
  env.pick = (user, ...slots) => env.press(user, 'plan_sel', { values: slots.map(String) });
  env.card = () => env.sent.find(m => m.id === env.match.plan.messageId);
  env.cardText = () => JSON.stringify(env.card().payload.components.map(c => c.toJSON()));
  env.posts = () => env.sent.filter(m => m.payload.content).map(m => m.payload.content);
  env.tickAt = async (ms) => { env.now = ms; await env.flow.tick(); };
  return env;
}

test('four players agree on a night, are reminded, and the room opens for it', async () => {
  const env = setup();
  await env.flow.showCard(env.match);
  assert.match(env.cardText(), /How do you want to play/);
  assert.match(env.cardText(), /turn-based \(0\/2\)/);

  await env.pick(A, THU_8PM, FRI_8PM);
  await env.pick(B, THU_8PM);
  await env.pick(C, THU_8PM, FRI_8PM);
  assert.match(env.cardText(), /3 of 4 · waiting for <@104>/);
  assert.equal(env.sent.length, 1); // edited in place so far
  await env.pick(D, THU_8PM);
  assert.equal(env.sent.length, 2);
  assert.equal(env.sent[0].deleted, true);
  assert.deepEqual(env.card().payload.allowedMentions.users, [A, B, C, D]);
  assert.match(env.cardText(), /Confirm Thu 31 Dec, 8pm UK/);
  assert.equal(env.rooms, 0);

  await env.press(B, `plan_ok_${THU_8PM}`);
  assert.equal(env.match.plan.date, THU_8PM);
  assert.match(env.cardText(), /plan_early.*plan_change/);
  assert.equal(env.flow.nudge(env.match), null);

  await env.tickAt(THU_8PM - 20 * mp.HOUR);
  await env.tickAt(THU_8PM - 19 * mp.HOUR);
  await env.tickAt(THU_8PM - 55 * mp.MINUTE);
  assert.equal(env.posts().filter(p => p.startsWith('⏰')).length, 2);
  assert.equal(env.rooms, 0);
  await env.tickAt(THU_8PM - 15 * mp.MINUTE);
  await env.tickAt(THU_8PM);
  assert.equal(env.rooms, 1);
  assert.match(env.posts().at(-1), /Live night!.*opening a \*\*codenames\.game\*\* room/s);
  assert.equal(mp.quietUntil(env.match.plan), THU_8PM - 15 * mp.MINUTE + 12 * mp.HOUR);

  // Not finished: next morning they can carry on turn-based or plan again.
  env.room = true;
  await env.tickAt(THU_8PM + 12 * mp.HOUR);
  assert.match(env.posts().at(-1), /isn't finished yet/);
  assert.equal(env.match.plan.started, 'turnbased');
  assert.equal(mp.quietUntil(env.match.plan), null);
  assert.match(env.cardText(), /Plan a live night \(optional\)/);
});

test('turn-based takes two players at first, and planning stays open', async () => {
  const env = setup();
  await env.flow.showCard(env.match);
  await env.press(A, 'plan_turn');
  await env.press(A, 'plan_turn'); // takes it back
  await env.press(B, 'plan_turn');
  assert.equal(env.match.plan.started, null);
  await Promise.all([env.press(C, 'plan_turn'), env.press(D, 'plan_turn')]);
  assert.equal(env.match.plan.started, 'turnbased');
  assert.equal(env.rooms, 1);
  assert.equal(env.posts().length, 1);
  assert.doesNotMatch(env.cardText(), /plan_turn/);

  env.room = true;
  for (const p of [A, B, C, D]) await env.pick(p, FRI_8PM);
  await env.press(A, `plan_ok_${FRI_8PM}`);
  await env.tickAt(FRI_8PM - 15 * mp.MINUTE);
  assert.equal(env.match.plan.started, 'live');
  assert.equal(env.rooms, 1); // same room
  assert.match(env.posts().at(-1), /same room/);
});

test('after 3 days without a date turn-based is suggested once, and one player can start it', async () => {
  const env = setup();
  await env.tickAt(NOW + 3 * mp.DAY - 1);
  assert.equal(env.sent.length, 1); // only the card, posted because it was missing
  await env.tickAt(NOW + 3 * mp.DAY);
  await env.tickAt(NOW + 4 * mp.DAY);
  assert.equal(env.sent.length, 2);
  assert.match(JSON.stringify(env.sent[1].payload.components.map(c => c.toJSON())), /plan_turn.*plan_keep/);
  assert.equal(env.match.plan.started, null); // never by itself
  await env.press(D, 'plan_turn');
  assert.equal(env.match.plan.started, 'turnbased');
});

test('a date can be moved or brought forward', async () => {
  const env = setup({ autoTables: false });
  for (const p of [A, B, C, D]) await env.pick(p, THU_8PM);
  await env.press(A, `plan_ok_${THU_8PM}`);
  assert.match((await env.pick(A)).content, /already set/);
  await env.press(C, 'plan_change');
  assert.equal(env.match.plan.date, null);
  assert.match(env.cardText(), /Confirm Thu/);
  await env.press(A, `plan_ok_${THU_8PM}`);
  await Promise.all([env.press(A, 'plan_early'), env.press(B, 'plan_early')]);
  assert.equal(env.match.plan.liveAt, NOW);
  assert.equal(env.posts().filter(p => p.includes('Live night!')).length, 1);
  assert.match(env.posts().at(-1), /It's time to play! Create a room/);
});

test('when nothing suits everyone they are told, and can suggest a time', async () => {
  const env = setup();
  await env.pick(A, THU_8PM);
  for (const p of [B, C]) await env.pick(p, FRI_8PM);
  await env.pick(D);
  assert.match(env.cardText(), /no time suits all of you/);
  assert.equal(env.flow.nudge(env.match).users.length, 4);
  const form = { fields: { getTextInputValue: id => ({ day: 'Sun', time: '4:30pm' })[id] } };
  await env.press(D, 'plan_other_form', form);
  const slot = Date.parse('2027-01-03T16:30:00Z');
  assert.deepEqual(env.match.plan.votes[D], [slot]);
  assert.ok(mp.offeredSlots(env.match.plan, NOW, DEADLINE).includes(slot));
  assert.match(env.posts().at(-1), /<@101> <@102> <@103> <@104> suggests/);
});

test('the pick menu shows a player their own answer and who else is free', async () => {
  const env = setup();
  await env.pick(A, THU_8PM);
  await env.pick(B, THU_8PM);
  const { components } = await env.press(A, 'plan_pick');
  const [menu] = components[0].toJSON().components;
  const thursday = menu.options.find(o => o.value === String(THU_8PM));
  assert.equal(thursday.default, true);
  assert.equal(thursday.description, 'Suits P102');
  assert.equal(menu.options.filter(o => o.default).length, 1);
  await env.press(A, 'plan_other');
  assert.equal(env.replies.at(-1).p.toJSON().components.length, 2);
});

test('only players answer; admins can decide; outsiders can do neither', async () => {
  const env = setup();
  assert.match((await env.press('999', 'plan_pick')).content, /Only the players/);
  assert.match((await env.press('555', 'plan_turn')).content, /or an admin/);
  assert.equal(env.match.plan.started, null);
  await env.press('999', 'plan_turn');
  assert.equal(env.match.plan.started, 'turnbased');
});

test('nudges go to whoever has not answered', async () => {
  const env = setup();
  await env.pick(A, THU_8PM);
  assert.deepEqual(env.flow.nudge(env.match).users, [B, C, D]);
  env.now = NOW + 2.5 * mp.DAY; // the turn-based suggestion is about to go out
  assert.equal(env.flow.nudge(env.match), null);
});

test('a posted room or a logged game counts as starting', async () => {
  const env = setup();
  await env.flow.noticeStarted(env.match);
  assert.equal(env.match.plan.started, 'turnbased');
  assert.equal(env.rooms, 0);
});

test('plan cards fit Discord limits with many times', () => {
  const match = newMatch();
  const slots = mp.offeredSlots(match.plan, NOW, DEADLINE);
  for (const p of [A, B, C, D]) match.plan.votes[p] = slots;
  const card = cards.planCard({
    stage: 'agreed', started: null, date: null, tally: mp.tally(match, NOW, DEADLINE), unanswered: [],
    confirmable: slots.slice(0, 3).map(slot => ({ slot, label: mp.ukLabel(slot) })), turnVotes: 1, turnVotesNeeded: 2,
  });
  const json = JSON.stringify(card.components.map(c => c.toJSON()));
  assert.ok(json.length < 6000);
  assert.match(json, /and 17 more/);
});
