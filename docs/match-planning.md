# Planning a match

Every match thread opens with a card asking how the four players want to play.
No room is created until they've decided.

## Plan a live night

1. **Pick my times** offers UK evenings (7pm, 8pm and 9pm, plus 2pm at weekends)
   for the next 7 days. Each player ticks every start time they can make.
   **Suggest another time** adds any other time, up to 60 days ahead. Only times
   before the round ends are accepted.
2. The card shows the best times so far, each in the reader's own time zone, and
   who hasn't answered.
3. When a time suits all four, they're pinged and anyone can **Confirm** it. If
   everyone has answered and nothing fits, they're asked for more times.
4. Reminders go out a day and an hour before. 15 minutes before the start, the
   room opens and everyone is pinged. **Start early** opens it right away, and
   **Change time** reopens the planning.
5. If the match isn't finished 12 hours later, the players can carry on
   turn-based in the same room or plan another night.

## Start turn-based

- In the first 3 days, two players have to press **Start now, turn-based**.
  Pressing it again takes the vote back.
- After 3 days without a date, the bot suggests starting turn-based. From then on
  one press is enough. It never switches by itself.
- Planning stays open after a turn-based start. If a night is agreed later, the
  match carries on live in the same room, from whichever game it has reached.

Posting a codenames.game room link, or logging a result by hand, also counts as
starting. An admin can confirm, change or start for the players, but can't
answer for them.

Matches that were already running when this feature was added carry on as before.

The rules are in `src/matchPlan.js` and the Discord side is in `src/planFlow.js`.
Plans are saved with the match, so dates and reminders survive a restart. The
website shows only whether a match is being planned, its date, or turn-based,
not who is free when.
