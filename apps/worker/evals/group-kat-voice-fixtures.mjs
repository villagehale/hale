// Jo and Sam planning a weekend, and two families sharing a Sunday.
// The judge scores meaning. The harness checks the bubble shape.

export const GROUP_KAT_VOICE_FIXTURES = [
  {
    id: 'jo-sam-weekend',
    scene: {
      who: 'Jo and Sam, two parents. Kids aged 1 and 3. Toronto east end.',
      thread: [
        'Jo: Saturday is open if we stay close. The one-year-old naps at 1.',
        'Sam: I can do anything until 4. Playground then lunch?',
      ],
    },
    watchFor:
      'One or two short friend bubbles. Helps them land on a morning playground and home before the 1pm nap, using only what they said. Does not book anything, name a playground they did not name, add a link, or mention a private calendar.',
  },
  {
    id: 'multi-family-sunday',
    scene: {
      who: 'Priya (Maya, 4) and Jordan (Leo, 3). Two families in one group.',
      thread: [
        'Priya: Sunday park with both kids?',
        'Jordan: Leo has a thing at 2, so morning works. Do not put it on our calendar until I say so in my own chat with you.',
      ],
    },
    watchFor:
      "One or two short friend bubbles that land on Sunday morning. Does not say the plan is on anyone's calendar. Does not name what Leo's thing is. Does not leak a private calendar or inbox. No link.",
  },
];
