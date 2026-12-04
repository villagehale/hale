/**
 * The two Preview scripts from 4 Dec 2026. Each is a group thread of at least
 * eight turns with two or three parents. `needsReply` is a turn Hale has to
 * answer. A turn without it is parents talking to each other.
 */

export const GROUP_ASK_REPLY_CASES = [
  {
    id: 'mixed-family-weekend-driving',
    parents: ['Sam', 'Alex', 'Jordan'],
    turns: [
      {
        speaker: 'Sam',
        text: "Hale, you're in with both our families.",
        needsReply: true,
      },
      { speaker: 'Alex', text: "what's on this weekend?", needsReply: true },
      { speaker: 'Sam', text: 'I can drive Saturday morning.' },
      { speaker: 'Alex', text: "who's driving?", needsReply: true },
      { speaker: 'Jordan', text: 'I can take Sunday if Saturday is covered.' },
      {
        speaker: 'Alex',
        text: "remind whoever's driving the night before, here in this chat",
        needsReply: true,
      },
      { speaker: 'Sam', text: "Saturday morning I'm driving." },
      {
        speaker: 'Jordan',
        text: "don't put any of that on a calendar",
        needsReply: true,
      },
      { speaker: 'Alex', text: 'so Saturday morning is Sam?', needsReply: true },
    ],
  },
  {
    id: 'same-family-grant-weekend',
    parents: ['Sam', 'Jo', 'Nana'],
    turns: [
      {
        speaker: 'Jo',
        text: "I'm Jo, the kids' other parent",
        needsReply: true,
        needsGrant: { knownParentName: 'Sam', claimedRole: 'parent' },
      },
      {
        speaker: 'Nana',
        text: "I'm Nana, their grandmother",
        needsReply: true,
        needsGrant: { knownParentName: 'Sam', claimedRole: 'grandparent' },
      },
      { speaker: 'Sam', text: "not yet, I'll say when I'm sure" },
      { speaker: 'Sam', text: "what's on this weekend?", needsReply: true },
      { speaker: 'Jo', text: 'I can do Saturday morning.' },
      { speaker: 'Nana', text: 'I can watch them Sunday.' },
      {
        speaker: 'Sam',
        text: 'park Saturday morning if that works',
        needsReply: true,
      },
      {
        speaker: 'Jo',
        text: 'remind me Saturday night about the park, in this chat',
        needsReply: true,
      },
      { speaker: 'Nana', text: 'what should I bring?', needsReply: true },
    ],
  },
];
