// The Discord side of planning a match (rules in src/matchPlan.js): the card in
// the match thread, its buttons, and the timed reminders.
//
// Button and form IDs: plan_pick, plan_sel, plan_other, plan_other_form,
// plan_turn, plan_keep, plan_ok_<ms>, plan_early, plan_change.
const {
  ActionRowBuilder, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags,
} = require('discord.js');
const cards = require('./cards');
const mp = require('./matchPlan');

const ts = (ms, style) => `<t:${Math.floor(ms / 1000)}:${style}>`;
const mentions = ids => ids.map(id => `<@${id}>`).join(' ');

// deps: { matches(), save(), deadline(), getThread(match), nameOf(id), isAdmin(interaction),
//   openRoom(match) (asks for a hosted room), autoTables, hasRoom(match), clock }
function createPlanFlow(deps) {
  const now = deps.clock || Date.now;
  const chains = new Map(); // threadId -> last card update, so updates don't overlap
  let ticking = false;

  const say = async (match, content, users = mp.playersOf(match)) => {
    const thread = await deps.getThread(match);
    if (thread) await thread.send({ content, allowedMentions: { parse: [], users } });
  };

  function cardPayload(match, pings = []) {
    const { plan } = match;
    const at = now();
    const deadline = deps.deadline();
    return cards.planCard({
      stage: mp.stage(match, at, deadline),
      started: plan.started,
      date: plan.date,
      tally: mp.tally(match, at, deadline),
      unanswered: mp.unanswered(match),
      confirmable: mp.agreedSlots(match, at, deadline).slice(0, 3).map(slot => ({ slot, label: mp.ukLabel(slot) })),
      turnVotes: plan.turnVotes.length,
      turnVotesNeeded: mp.turnVotesNeeded(match, at),
      pings,
    });
  }

  function serial(match, fn) {
    const run = (chains.get(match.threadId) || Promise.resolve()).then(fn).catch(e => console.error(`[plan] Match ${match.matchNumber}: ${e.message}`));
    chains.set(match.threadId, run);
    return run;
  }

  // Update the card in place, or post it afresh at the bottom of the thread when
  // there is something the players should notice.
  function showCard(match, { repost = false, pings = [] } = {}) {
    return serial(match, async () => {
      const thread = await deps.getThread(match);
      if (!thread) return;
      const { plan } = match;
      const old = plan.messageId ? await thread.messages.fetch(plan.messageId).catch(() => null) : null;
      if (old && !repost) {
        await old.edit(cardPayload(match));
        return;
      }
      const sent = await thread.send(cardPayload(match, pings));
      plan.messageId = sent.id;
      await deps.save();
      if (old) await old.delete().catch(() => null);
    });
  }

  // After an answer: tell everyone once when a time suits all, or when none does.
  async function afterAnswer(match) {
    const { plan } = match;
    const reached = mp.stage(match, now(), deps.deadline());
    const news = ['agreed', 'no_overlap'].includes(reached) && plan.announced !== reached;
    plan.announced = reached;
    await deps.save();
    await showCard(match, news ? { repost: true, pings: mp.playersOf(match) } : {});
  }

  // Where the games are played, once the match starts.
  function roomNote(match) {
    if (deps.hasRoom(match)) return 'Carry on in the same room: the card above has the link.';
    if (deps.autoTables) return "I'm opening a **codenames.game** room and will post it here. If it isn't here in a few minutes, create one and post the link.";
    return 'Create a room at https://codenames.game and post the link here.';
  }

  async function goTurnBased(match) {
    mp.startTurnBased(match.plan); // before anything is awaited, so two presses can't start it twice
    await deps.save();
    await say(match, `🐢 ${mentions(mp.playersOf(match))} **This match is on, turn-based.** Play your turn whenever suits you. ${roomNote(match)}\nYou can still plan a live night with the card below.`);
    await showCard(match, { repost: true });
    if (!deps.hasRoom(match)) await deps.openRoom(match);
  }

  async function goLive(match, { early = false } = {}) {
    const { plan } = match;
    const start = early ? null : plan.date;
    mp.startLive(plan, now());
    await deps.save();
    const when = start && start > now() ? `You start ${ts(start, 'R')}.` : "It's time to play!";
    await say(match, `🎉 ${mentions(mp.playersOf(match))} **Live night!** ${when} ${roomNote(match)}`);
    await showCard(match);
    if (!deps.hasRoom(match)) await deps.openRoom(match);
  }

  // ── Timed steps ──────────────────────────────────────────────────────────

  async function runDue(match) {
    const { plan } = match;
    const everyone = mp.playersOf(match);
    if (!plan.messageId && !plan.started) await showCard(match); // it couldn't be posted when the match opened
    const action = mp.dueAction(plan, now());
    if (action === 'open') await goLive(match);
    else if (action === 'hour' || action === 'day') {
      plan.reminded = { day: true, hour: action === 'hour' || plan.reminded.hour };
      await deps.save();
      await say(match, `⏰ ${mentions(everyone)} Your live Codenames night starts ${ts(plan.date, 'R')} (${ts(plan.date, 'F')}).`);
    } else if (action === 'end') {
      mp.endNight(plan);
      await deps.save();
      await say(match, `🌙 ${mentions(everyone)} This match isn't finished yet. Carry on turn-based in the same room, or plan another night below.`);
      await showCard(match, { repost: true });
    } else if (action === 'suggest') {
      plan.suggested = true;
      await deps.save();
      const thread = await deps.getThread(match);
      if (thread) await thread.send(cards.planSuggestCard({ players: everyone }));
      await showCard(match); // one press now starts it: the card's button says so
    }
  }

  // Called every minute. State is saved before anything is posted, so nothing is sent twice.
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      for (const match of [...deps.matches()]) {
        if (!match.plan) continue;
        try { await runDue(match); } catch (e) { console.error(`[plan] Match ${match.matchNumber}: ${e.message}`); }
      }
    } finally {
      ticking = false;
    }
  }

  // The match got going without the buttons: a room was posted or a game was logged.
  async function noticeStarted(match) {
    if (mp.isStarted(match)) return;
    mp.startTurnBased(match.plan);
    await deps.save();
    await showCard(match);
  }

  // The message that chases a match still being planned, or null when there's nothing to chase.
  function nudge(match) {
    const { plan } = match;
    if (plan.date || plan.liveAt || Math.abs(plan.suggestAt - now()) < mp.DAY) return null;
    const waiting = mp.unanswered(match);
    const all = mp.playersOf(match);
    if (mp.agreedSlots(match, now(), deps.deadline()).length) {
      return { users: all, content: `📅 ${mentions(all)} there's a time that suits everyone. Press **Confirm** on the planning card to set it.` };
    }
    if (waiting.length) return { users: waiting, content: `📅 ${mentions(waiting)} when can you play this match? Press **Pick my times** on the planning card.` };
    return { users: all, content: `📅 ${mentions(all)} no time suits everyone yet. Add more with **Pick my times** or **Suggest another time**, or start turn-based.` };
  }

  // ── Buttons and forms ────────────────────────────────────────────────────

  const whisper = (interaction, content) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

  // The card itself is updated separately. The change is already made, so a
  // failed acknowledgement mustn't stop the rest.
  const acknowledge = interaction => { interaction.deferUpdate().catch(() => null); };

  async function handle(interaction) {
    const id = interaction.customId;
    const user = interaction.user.id;
    const match = deps.matches().find(m => m.threadId === interaction.channelId);
    if (!match || !match.plan) return whisper(interaction, 'This match is no longer being planned.');
    const isPlayer = mp.playersOf(match).includes(user);
    const { plan } = match;
    const ownAnswer = ['plan_pick', 'plan_sel', 'plan_other', 'plan_other_form'].includes(id);
    if (!isPlayer && (ownAnswer || !deps.isAdmin(interaction))) {
      return whisper(interaction, ownAnswer ? 'Only the players in this match can pick times.' : 'Only the players in this match or an admin can do that.');
    }
    if (plan.liveAt) return whisper(interaction, 'This match is already being played live.');
    if (plan.date && !['plan_early', 'plan_change'].includes(id)) {
      return whisper(interaction, `A night is already set for ${ts(plan.date, 'F')}. Press **Change time** on the card first.`);
    }
    const at = now();
    const deadline = deps.deadline();

    if (id === 'plan_pick') {
      const slots = mp.offeredSlots(plan, at, deadline);
      if (!slots.length) return whisper(interaction, 'There are no times left before the round ends.');
      const mine = plan.votes[user] || [];
      const table = new Map(mp.tally(match, at, deadline).map(t => [t.slot, t.free.filter(p => p !== user)]));
      const menu = new StringSelectMenuBuilder().setCustomId('plan_sel').setPlaceholder('Every time you can make')
        .setMinValues(0).setMaxValues(slots.length)
        .addOptions(slots.map(slot => {
          const others = (table.get(slot) || []).map(deps.nameOf).join(', ');
          return { label: mp.ukLabel(slot), value: String(slot), default: mine.includes(slot), ...(others ? { description: `Suits ${others}`.slice(0, 100) } : {}) };
        }));
      return interaction.reply({
        content: 'Pick **every** start time you can make, in **UK time**. The card shows them in your own time zone. If none suit you, clear them all.',
        components: [new ActionRowBuilder().addComponents(menu)], flags: MessageFlags.Ephemeral,
      });
    }

    if (id === 'plan_sel') {
      const offered = new Set(mp.offeredSlots(plan, at, deadline));
      plan.votes[user] = interaction.values.map(Number).filter(slot => offered.has(slot)).sort((a, b) => a - b);
      const n = plan.votes[user].length;
      await interaction.update({
        content: n ? `✅ Saved: ${plan.votes[user].map(s => ts(s, 'f')).join(' · ')}\nPick again any time to change it.` : "✅ Saved: none of those suit you. **Suggest another time** if you know one that does.",
        components: [],
      });
      return afterAnswer(match);
    }

    if (id === 'plan_other') {
      const field = (fieldId, label, example) => new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId(fieldId).setLabel(label).setPlaceholder(example).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(20));
      return interaction.showModal(new ModalBuilder().setCustomId('plan_other_form').setTitle('Suggest another time').addComponents(
        field('day', 'Day', 'e.g. Thu, 24 Dec or 24/12'), field('time', 'Start time (UK time)', 'e.g. 8:30pm or 20:30')));
    }

    if (id === 'plan_other_form') {
      const { slot, error } = mp.parseCustomTime(interaction.fields.getTextInputValue('day'), interaction.fields.getTextInputValue('time'), at, deadline);
      if (error) return whisper(interaction, `⚠️ ${error}`);
      const known = mp.offeredSlots(plan, at, deadline).includes(slot);
      if (!known) {
        plan.extra = plan.extra.filter(s => s > at);
        if (plan.extra.length >= mp.MAX_EXTRA) return whisper(interaction, 'There are already plenty of suggested times. Please pick from those.');
        plan.extra.push(slot);
      }
      plan.votes[user] = [...new Set([...(plan.votes[user] || []), slot])].sort((a, b) => a - b);
      await whisper(interaction, `✅ You can make ${ts(slot, 'F')}.`);
      const others = mp.playersOf(match).filter(p => p !== user);
      if (!known && others.length) {
        await say(match, `📅 ${mentions(others)} <@${user}> suggests ${ts(slot, 'F')}. If it suits you, add it with **Pick my times** on the planning card.`, others);
      }
      return afterAnswer(match);
    }

    if (id.startsWith('plan_ok_')) {
      const slot = Number(id.slice('plan_ok_'.length));
      if (!mp.agreedSlots(match, at, deadline).includes(slot)) {
        await whisper(interaction, "That time no longer suits everyone. Check the card for what's left.");
        return showCard(match);
      }
      mp.setDate(plan, slot, at);
      acknowledge(interaction);
      await deps.save();
      await say(match, `📅 ${mentions(mp.playersOf(match))} **It's a date!** Your live night starts ${ts(slot, 'F')} (${ts(slot, 'R')}). I'll remind you before it.`);
      return showCard(match, { repost: true });
    }

    if (id === 'plan_change') {
      if (!plan.date) return whisper(interaction, 'No night is set at the moment.');
      const was = plan.date;
      mp.clearDate(plan, at);
      plan.announced = mp.stage(match, at, deadline);
      acknowledge(interaction);
      await deps.save();
      await say(match, `📅 ${mentions(mp.playersOf(match))} <@${user}> wants to move the live night from ${ts(was, 'F')}. Update your times below, then confirm a new one.`);
      return showCard(match, { repost: true });
    }

    if (id === 'plan_early') {
      if (!plan.date) return whisper(interaction, 'No night is set at the moment.');
      acknowledge(interaction);
      return goLive(match, { early: true });
    }

    if (id === 'plan_keep') {
      return interaction.update(cards.noticeCard(`📅 Still planning a live night. Use the planning card to pick times.\n-# <@${user}> chose to keep planning.`));
    }

    if (id === 'plan_turn') {
      if (plan.started) return whisper(interaction, 'This match is already being played turn-based.');
      const needed = mp.turnVotesNeeded(match, at);
      if (isPlayer && needed > 1) {
        const again = plan.turnVotes.includes(user);
        plan.turnVotes = again ? plan.turnVotes.filter(p => p !== user) : [...plan.turnVotes, user];
        if (plan.turnVotes.length < needed) {
          await whisper(interaction, again
            ? 'OK, you no longer want to start turn-based.'
            : 'Noted. It starts as soon as one more player presses it. Press again to change your mind.');
          await deps.save();
          return showCard(match);
        }
      }
      acknowledge(interaction);
      return goTurnBased(match);
    }
    return undefined;
  }

  return { handle, tick, nudge, noticeStarted, showCard };
}

module.exports = { createPlanFlow };
