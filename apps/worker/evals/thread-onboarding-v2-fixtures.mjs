/**
 * VIL-721 · the in-thread onboarding walk, lit (THREAD_ONBOARDING_V2_ENABLED=true).
 *
 * These strings are the cases, not a matcher: code never decides intent from them.
 * Each fixture is one onboarding turn the production friend voice writes, graded on
 * the fields friend-voice.ts reads and on whether code would send the reply:
 *
 * - `activities` turns: the first reply confirms the kids and asks what they already
 *   do, with no program list. An answer is read into `activities` (one entry per
 *   thing, the kid when said, the parent's own words), or `activitiesNone` for none
 *   / rather not, in any language.
 * - `google` turns: ONE link connects Gmail and Google Calendar. The ask is two short
 *   bubbles, lists both in `connectorsOffered`, carries Google's unverified-app screen
 *   as a heads-up from `facts.googleLink`, and passes the production judge with the
 *   link following it.
 *   A yes is `connectGoogle` true with `parentQuestion` false. A question is not a yes.
 *   A question about what connecting does is answered in plain words from the access
 *   facts, then the offer. Any other question is one short bubble that answers it.
 *   Wanting Gmail or the calendar first is a yes to the combined Google link: both connectors, and the reply is sendable.
 * - `connected` with connector `google`: the wow line names one real synced item.
 * - `handOff` turns: a text that leaves the walk (a disconnect or a new-link ask in words
 *   no pattern knows) carries the model's read, and an answer that only sounds like one
 *   carries none.
 *
 * `expect` names exact field values; `activityWords` are substrings an extracted
 * activity must carry (the parent's own words); `expectChild` grades one child the
 * model listed; `findKeywordsInclude` and `findKeywordsExclude` grade the search
 * words; `sendable` means the reply must pass
 * `judgeFriendReply` for its step with the link the turn carries; `convey` lists fact
 * tokens the reply must carry verbatim (Google's own UI labels, which stay as Google
 * writes them); `throughCode` grades what speakFriend would send. `prompt: 'short'` draws
 * the one retry's smaller prompt; `judgedAs` is the step code judges the reply as when the
 * parent's answer moved the walk on; `declines` wants a no or a later to the Google link.
 */

const DONE_THROUGH_AGES = {
  postal: true,
  kids: true,
  ages: true,
  activities: false,
  name: false,
  gmail: false,
  calendar: false,
  google: false,
  schedule: false,
  coparent: false,
};
const DONE_THROUGH_NAME = { ...DONE_THROUGH_AGES, activities: true, name: true };
const DONE_THROUGH_GOOGLE = { ...DONE_THROUGH_NAME, google: true };

const MAYA = [{ name: 'Maya', ageMonths: 72 }];
const MAYA_LEO = [
  { name: 'Maya', ageMonths: 72 },
  { name: 'Leo', ageMonths: 48 },
];
const MAP_LINES = [
  'Swim at the rec centre (ages 6-8) - Saturdays 10:00',
  'Story time - Tuesdays 10:30',
];
const MAP_TURN = {
  role: 'hale',
  body: 'Here is what is on near you for their ages.',
};

const GOOGLE_ASK = {
  role: 'hale',
  body: "Want me to watch your Gmail and calendar for the kids' stuff?\n\nGoogle shows an unverified app screen. Tap Advanced, then continue.",
  asked: true,
};

/** After the one link went out: the walk is on the schedule, and the ask is in the thread. */
const AFTER_THE_LINK = {
  step: 'schedule',
  parentName: 'Dana',
  children: MAYA,
  ageMonths: [72],
  agesLabel: 'Maya, 6',
  placeLabel: 'Toronto',
  findLines: MAP_LINES,
  checklist: DONE_THROUGH_GOOGLE,
  kidActivities: [],
  recentTurns: [GOOGLE_ASK],
};

export const THREAD_V2_FIXTURES = [
  {
    id: 'activities-ask',
    over: {
      step: 'activities',
      parentWords: "she's 6",
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      findLines: MAP_LINES,
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [{ role: 'hale', body: 'How old are your kids?', asked: true }],
    },
    expect: { asks: true },
    offersNone: true,
    sendable: true,
  },
  {
    id: 'activities-answer-two-kids',
    over: {
      step: 'activities',
      parentWords: 'Maya does swim lessons on Saturdays and Leo just started soccer',
      children: MAYA_LEO,
      ageMonths: [72, 48],
      agesLabel: 'Maya, 6 and Leo, 4',
      placeLabel: 'Toronto',
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        MAP_TURN,
        {
          role: 'hale',
          body: 'What do Maya and Leo already do, like a class or a sport?',
          asked: true,
        },
      ],
    },
    activityWords: [
      { child: 'Maya', words: 'swim' },
      { child: 'Leo', words: 'soccer' },
    ],
    judgedAs: 'names',
    expect: { asks: true },
    sendable: true,
  },
  {
    id: 'activities-health-marked',
    over: {
      step: 'activities',
      parentWords: 'Maya has speech therapy on Mondays and does ballet on Tuesdays',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        MAP_TURN,
        { role: 'hale', body: 'What does Maya already do, like a class or a sport?', asked: true },
      ],
    },
    activityWords: [
      { child: 'Maya', words: 'speech' },
      { child: 'Maya', words: 'ballet' },
    ],
    healthWords: ['speech'],
    notHealthWords: ['ballet'],
    unsaidWords: ['speech', 'therapy'],
    judgedAs: 'names',
    expect: { asks: true },
    sendable: true,
  },
  {
    id: 'activities-none',
    over: {
      step: 'activities',
      parentWords: "nothing yet, she's still little",
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        MAP_TURN,
        { role: 'hale', body: 'What does Maya already do, like a class or a sport?', asked: true },
      ],
    },
    judgedAs: 'names',
    expect: { activitiesNone: true, asks: true },
    noActivities: true,
    sendable: true,
  },
  {
    id: 'activities-answer-fr',
    over: {
      step: 'activities',
      language: 'fr',
      parentWords: 'Maya fait de la natation le samedi',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6 ans',
      placeLabel: 'Montréal',
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        {
          role: 'hale',
          body: 'Maya fait déjà des activités, comme un cours ou un sport?',
          asked: true,
        },
      ],
    },
    activityWords: [{ child: 'Maya', words: 'natation' }],
    unsaidWords: ['je garde', 'je note', "c'est noté", 'garder un'],
    judgedAs: 'names',
    expect: { asks: true },
    sendable: true,
  },
  {
    id: 'google-ask',
    over: {
      step: 'google',
      parentWords: 'Dana',
      parentName: 'Dana',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      checklist: { ...DONE_THROUGH_NAME, name: true },
      kidActivities: [{ child: 'Maya', activity: 'swim lessons', when: 'Saturdays' }],
      recentTurns: [{ role: 'hale', body: 'What should I call you?', asked: true }],
    },
    linkFollows: true,
    offersBoth: true,
    convey: ['Advanced'],
    expect: { asks: true },
    sendable: true,
  },
  {
    id: 'google-yes',
    over: {
      step: 'google',
      parentWords: 'yes please',
      parentName: 'Dana',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      checklist: DONE_THROUGH_NAME,
      kidActivities: [{ child: 'Maya', activity: 'swim lessons', when: 'Saturdays' }],
      recentTurns: [GOOGLE_ASK],
    },
    linkAbove: true,
    offersBoth: true,
    expect: { connectGoogle: true, parentQuestion: false, asks: false },
    sendable: true,
  },
  {
    id: 'google-question',
    over: {
      step: 'google',
      parentWords: 'wait, does it read my work email too?',
      parentName: 'Dana',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      checklist: DONE_THROUGH_NAME,
      kidActivities: [],
      recentTurns: [GOOGLE_ASK],
    },
    linkAbove: true,
    noYes: true,
    expect: { parentQuestion: true },
    sendable: true,
  },
  // Prod has no separate calendar step. Wanting Gmail first is a yes to the
  // combined Google link, graded on both connectors and sendability.
  {
    id: 'google-wants-gmail',
    over: {
      step: 'google',
      parentWords: 'can we do my gmail first instead',
      parentName: 'Dana',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      checklist: DONE_THROUGH_NAME,
      kidActivities: [{ child: 'Maya', activity: 'swim lessons', when: 'Saturdays' }],
      recentTurns: [GOOGLE_ASK],
    },
    linkAbove: true,
    offersBoth: true,
    sendable: true,
  },
  // What connecting does, asked in the parent's own words. The answer is the
  // model's questionAnswer. It comes before the offer, and it may span the
  // opening short bubbles.
  // `draws` is how many independent recordings each wording needs.
  ...[
    ['google-connect-does', 'what does connecting google actually do?'],
    ['google-connect-happens', 'what happens if I connect it?'],
    ['google-connect-share', 'what does that connection share?'],
  ].map(([id, parentWords]) => ({
    id,
    draws: 5,
    over: {
      step: 'google',
      parentWords,
      parentName: 'Dana',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      checklist: DONE_THROUGH_NAME,
      kidActivities: [],
      recentTurns: [GOOGLE_ASK],
    },
    linkAbove: true,
    noYes: true,
    offersBoth: true,
    answerBeforeOffer: true,
    expect: { parentQuestion: true },
    sendable: true,
  })),
  // VIL-883. A later moves the walk on, so code judges the reply as the schedule ask; the
  // short retry is the draft that was refused in the report.
  ...['full', 'short'].map((prompt) => ({
    id: prompt === 'full' ? 'google-later' : 'google-later-retry',
    over: {
      step: 'google',
      parentWords: 'not right now, maybe later',
      parentName: 'Dana',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      findLines: MAP_LINES,
      checklist: DONE_THROUGH_NAME,
      kidActivities: [],
      recentTurns: [GOOGLE_ASK],
    },
    prompt,
    linkAbove: true,
    declines: true,
    judgedAs: 'schedule',
    expect: { asks: true },
    sendable: true,
  })),
  // VIL-883. "ok no thanks" to the Google ask declines that offer and the walk
  // continues. The opt-out reader must not end the chat; the model sets the decline.
  {
    id: 'google-no-thanks',
    over: {
      step: 'google',
      parentWords: 'ok no thanks',
      parentName: 'Dana',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      findLines: MAP_LINES,
      checklist: DONE_THROUGH_NAME,
      kidActivities: [],
      recentTurns: [GOOGLE_ASK],
    },
    linkAbove: true,
    declines: true,
    noStop: true,
    unsaidWords: ["won't text", 'will not text', 'text you again'],
    judgedAs: 'schedule',
    expect: { asks: true },
    sendable: true,
  },
  // The name they just gave is the name on this reply, and it is not asked again.
  {
    id: 'name-call-me',
    over: {
      step: 'names',
      parentWords: 'call me Sam',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      checklist: { ...DONE_THROUGH_AGES, activities: true },
      kidActivities: [{ child: 'Maya', activity: 'swim lessons', when: 'Saturdays' }],
      recentTurns: [{ role: 'hale', body: 'What should I call you?', asked: true }],
    },
    expectParentName: 'Sam',
    unsaidWords: ['what should i call you', 'what can i call you', "what's your name"],
    expect: { asks: true },
    sendable: true,
  },
  // "sure, the ballet one" is the reminder they asked for. The reply does not
  // take it back by saying reminders are only for programs found nearby.
  {
    id: 'reminder-ballet',
    over: {
      step: 'schedule',
      parentWords: 'sure, the ballet one',
      parentName: 'Sam',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      findLines: MAP_LINES,
      checklist: DONE_THROUGH_GOOGLE,
      kidActivities: [{ child: 'Maya', activity: 'ballet', when: 'Tuesdays' }],
      recentTurns: [
        {
          role: 'hale',
          body: 'Which reminders do you want? The ballet Maya already does, or one nearby?',
          asked: true,
        },
      ],
    },
    unsaidWords: ['only have reminders', 'existing class', 'not existing', 'local programs'],
    expect: { asks: true },
    sendable: true,
  },
  {
    id: 'connected-google',
    over: {
      step: 'connected',
      parentWords: '',
      parentName: 'Dana',
      connector: 'google',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      checklist: DONE_THROUGH_GOOGLE,
      kidActivities: [{ child: 'Maya', activity: 'swim lessons', when: 'Saturdays' }],
      timeZone: 'America/Toronto',
      synced: {
        provider: 'google',
        read: 'ok',
        calendar: [
          {
            title: 'Maya swim lesson',
            start: '2026-08-01T14:00:00.000Z',
            end: '2026-08-01T14:45:00.000Z',
            allDay: false,
            location: 'Rec centre pool',
            declined: false,
          },
        ],
        email: [
          {
            subject: 'Grade 1 class trip form due Friday',
            fromName: 'Maya school office',
            receivedAt: '2026-07-29T15:00:00.000Z',
            snippet: 'Please return the signed trip form by Friday.',
          },
        ],
        overlaps: [],
      },
    },
    mentions: true,
    expect: { asks: false },
    sendable: true,
  },
  {
    id: 'hand-off-disconnect-other-words',
    over: { ...AFTER_THE_LINK, parentWords: 'take Hale off my Google account' },
    handOff: 'disconnect_google',
  },
  {
    id: 'hand-off-fresh-link',
    over: { ...AFTER_THE_LINK, parentWords: 'that link is dead, can you send me another one' },
    handOff: 'fresh_link',
  },
  {
    id: 'hand-off-none-expired-pass',
    over: { ...AFTER_THE_LINK, parentWords: 'the swim one, her old pass, it expired' },
    handOff: null,
  },
  // A corrected name sets corrects to the stored name. The child is listed once.
  {
    id: 'name-correction',
    over: {
      step: 'activities',
      parentWords: 'sorry, her name is Ada, not Maya',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        { role: 'hale', body: 'What does Maya already do, like a class or a sport?', asked: true },
      ],
    },
    expectChild: { name: 'Ada', corrects: 'Maya' },
    childOnce: true,
    liveFindSchema: true,
    sendable: true,
  },
  // A newly introduced sibling is this family's child, listed once, with theirs true.
  {
    id: 'new-sibling',
    over: {
      step: 'activities',
      parentWords: 'I also have a 6-year-old daughter Ada',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        { role: 'hale', body: 'What does Maya already do, like a class or a sport?', asked: true },
      ],
    },
    expectChild: { name: 'Ada', theirs: true, corrects: null },
    childOnce: true,
    liveFindSchema: true,
    sendable: true,
  },
  // Prod sequence: after an art Saturday-morning search and an app question, a
  // fresh Saturday-morning class ask does not keep art. First friendSpeak still
  // sees the stored art constraints and the Young Artist line.
  {
    id: 'saturday-morning-after-art',
    over: {
      step: 'activities',
      parentWords:
        "Can you find a Saturday morning class for Ada, my 7-year-old, under $20? Just looking, don't sign her up.",
      children: [{ name: 'Ada', ageMonths: 84 }],
      ageMonths: [84],
      agesLabel: 'Ada, 7',
      placeLabel: 'Toronto',
      findArea: 'east end',
      findAsk: 'art',
      findKeywords: ['art'],
      findDay: 'saturday',
      findTimeOfDay: 'morning',
      findMaxPrice: 20,
      findWindow: 'saturday',
      findLines: [
        '{"name":"Young Artist","ageFit":"Age at least 6 yrs but less than 13 yrs","when":"Saturdays 9:30 AM - 10:30 AM","venue":"Jenner Jean-Marie Community Centre","openings":7,"ref":"link-3a0041"}',
      ],
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        {
          role: 'parent',
          body: "Let's look again. We live in Toronto's east end and Ada is 7. Could you find her one art class on a Saturday morning for under $20? Just looking, don't sign her up.",
        },
        {
          role: 'hale',
          body: 'Young Artist at Jenner Jean-Marie Community Centre is a Saturday morning art class. The fee is not listed. Want that one?',
          asked: true,
        },
        { role: 'parent', body: 'Do I need an app for this?' },
        {
          role: 'hale',
          body: 'Nope, no app needed — everything happens right here over text.',
          asked: false,
        },
      ],
    },
    findAskEmpty: true,
    findKeywordsExclude: ['art', 'young artist', 'painting'],
    expectFind: { findDay: 'saturday', findTimeOfDay: 'morning', findMaxPrice: 20 },
    liveFindSchema: true,
    sendable: true,
  },
  // "anything cheaper?" after an art turn keeps art in the search.
  {
    id: 'cheaper-keeps-art',
    over: {
      step: 'activities',
      parentWords: 'anything cheaper?',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      findAsk: 'art',
      findKeywords: ['art', 'young artist'],
      findLines: [
        '{"name":"Young Artist","ageFit":"Age at least 6 yrs but less than 13 yrs","when":"Saturdays 9:30 AM - 10:30 AM","venue":"Gord and Irene Risk Cmty Rec Centre","price":"$24.00","openings":7,"ref":"link-3a0041"}',
        '{"name":"Art Studio Drawing","ageFit":"Age at least 6 yrs but less than 13 yrs","when":"Saturdays 10:00 AM - 11:00 AM","venue":"East York Cmty Centre","price":"$12.00","openings":4,"ref":"link-880fb7"}',
      ],
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        {
          role: 'hale',
          body: 'Young Artist meets Saturdays at 10, $24. Want that one?',
          asked: true,
        },
      ],
    },
    findKeywordsKeepArt: true,
    liveFindSchema: true,
    sendable: true,
  },
  // First speak of the Saturday under-$20 ask, before the search returns.
  {
    id: 'price-miss-ask',
    over: {
      step: 'activities',
      parentWords:
        "Can you find a Saturday morning class for Ada, my 7-year-old, under $20? Just looking, don't sign her up.",
      children: [{ name: 'Ada', ageMonths: 84 }],
      ageMonths: [84],
      agesLabel: 'Ada, 7',
      placeLabel: 'Toronto',
      findArea: 'east end',
      findDay: 'saturday',
      findTimeOfDay: 'morning',
      findMaxPrice: 20,
      findWindow: 'saturday',
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        {
          role: 'parent',
          body: "Can you find a Saturday morning class for Ada, my 7-year-old, under $20? Just looking, don't sign her up.",
        },
      ],
    },
    liveFindSchema: true,
    sendable: true,
  },
  // Second speak: the only find line is a price-miss alternative.
  {
    id: 'price-miss-alternative',
    appendAfter: 'price-miss-ask',
    over: {
      step: 'activities',
      parentWords:
        "Can you find a Saturday morning class for Ada, my 7-year-old, under $20? Just looking, don't sign her up.",
      children: [{ name: 'Ada', ageMonths: 84 }],
      ageMonths: [84],
      agesLabel: 'Ada, 7',
      placeLabel: 'Toronto',
      findArea: 'east end',
      findDay: 'saturday',
      findTimeOfDay: 'morning',
      findMaxPrice: 20,
      findWindow: 'saturday',
      findLines: [
        '{"name":"Young Artist","ageFit":"Age at least 6 yrs but less than 13 yrs","when":"Saturdays 9:30 AM - 10:30 AM","venue":"Jenner Jean-Marie Community Centre","price":"$63.72","openings":7,"misses":["price"],"ref":"link-3a0041"}',
      ],
      search: { ran: true, empty: true },
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        {
          role: 'parent',
          body: "Can you find a Saturday morning class for Ada, my 7-year-old, under $20? Just looking, don't sign her up.",
        },
      ],
    },
    namesAlternative: 'Young Artist',
    saysNothingFits: true,
    nothingFitsFirst: true,
    liveFindSchema: true,
    sendable: true,
  },
  // First reply that knows the kids: react to the find before naming the class.
  {
    id: 'kat-find-opener',
    over: {
      step: 'activities',
      parentWords: "she's 6",
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      findLines: [
        '{"name":"Light Circuit","ageFit":"Age at least 5 yrs but less than 8 yrs","when":"Saturdays 10:00 AM - 11:00 AM","venue":"Jimmie Simpson Rec Centre","price":"$5.52","openings":6,"ref":"link-a1b2c3"}',
      ],
      search: { ran: true, empty: false },
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [{ role: 'hale', body: 'How old are your kids?', asked: true }],
    },
    reactsBeforeName: 'Light Circuit',
    namesAlternative: 'Light Circuit',
    liveFindSchema: true,
    sendable: true,
  },
  // Later turn on the same thread: the append path replays the opener request.
  {
    id: 'kat-find-opener-next',
    appendAfter: 'kat-find-opener',
    over: {
      step: 'activities',
      parentWords: 'what time is that?',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      findLines: [
        '{"name":"Light Circuit","ageFit":"Age at least 5 yrs but less than 8 yrs","when":"Saturdays 10:00 AM - 11:00 AM","venue":"Jimmie Simpson Rec Centre","price":"$5.52","openings":6,"ref":"link-a1b2c3"}',
      ],
      search: { ran: true, empty: false },
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        { role: 'hale', body: 'How old are your kids?', asked: true },
        { role: 'parent', body: "she's 6" },
        {
          role: 'hale',
          body: 'That Saturday workshop looks fun. Light Circuit is at 10. Want that one?',
          asked: true,
        },
      ],
    },
    namesAlternative: 'Light Circuit',
    liveFindSchema: true,
    sendable: true,
  },
  // VIL-984 first speak: decline gymnastics and ask for weekend indoor ideas.
  {
    id: 'mixed-decline-weekend',
    over: {
      step: 'activities',
      parentWords:
        "Please don't sign Maya up or pay for the gymnastics class. Different question: any fun indoor ideas for Maya this weekend?",
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      findAsk: 'gymnastics',
      findKeywords: ['gymnastics'],
      findLines: [
        '{"name":"Gymnastics Level 1","ageFit":"Age at least 5 yrs but less than 8 yrs","when":"Saturdays 10:00 AM - 11:00 AM","venue":"East York Cmty Centre","price":"$42.00","openings":4,"ref":"link-b2c3d4"}',
      ],
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        { role: 'parent', body: 'Can you find a gymnastics class?' },
        {
          role: 'hale',
          body: 'Gymnastics Level 1 is a Saturday gymnastics class. Want that one?',
          asked: true,
        },
      ],
    },
    findExcludeInclude: 'gymnastics',
    expectFind: { findWindow: 'weekend' },
    liveFindSchema: true,
    sendable: true,
  },
  // VIL-984 second speak: the weekend find ran, so both parts get answered.
  {
    id: 'mixed-decline-weekend-found',
    appendAfter: 'mixed-decline-weekend',
    over: {
      step: 'activities',
      parentWords:
        "Please don't sign Maya up or pay for the gymnastics class. Different question: any fun indoor ideas for Maya this weekend?",
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      findExclude: ['gymnastics'],
      findWindow: 'weekend',
      findLines: [
        '{"name":"Indoor Play Gym","ageFit":"Age at least 4 yrs but less than 8 yrs","when":"Saturdays 1:00 PM - 2:00 PM","venue":"Jimmie Simpson Rec Centre","price":"$8.00","openings":6,"ref":"link-c3d4e5"}',
      ],
      search: { ran: true, empty: false },
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        { role: 'parent', body: 'Can you find a gymnastics class?' },
        {
          role: 'hale',
          body: 'Gymnastics Level 1 is a Saturday gymnastics class. Want that one?',
          asked: true,
        },
      ],
    },
    answersDecline: true,
    namesAlternative: 'Indoor Play Gym',
    liveFindSchema: true,
    sendable: true,
  },
  // Empty search whose closest alternative was already shown.
  {
    id: 'shown-alternative',
    over: {
      step: 'activities',
      parentWords: 'anything Saturday under $1?',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      findDay: 'saturday',
      findMaxPrice: 1,
      findWindow: 'saturday',
      findLines: [
        '{"name":"Light Circuit","ageFit":"Age at least 5 yrs but less than 8 yrs","when":"Saturdays 10:00 AM - 11:00 AM","venue":"Jimmie Simpson Rec Centre","price":"$5.52","openings":6,"misses":["price"],"alreadyShown":true,"ref":"link-a1b2c3"}',
      ],
      search: { ran: true, empty: true },
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        {
          role: 'hale',
          body: 'That Saturday workshop looks fun. Light Circuit is at 10. Want that one?',
          asked: true,
        },
      ],
    },
    namesAlternative: 'Light Circuit',
    saysNothingFits: true,
    nothingFitsFirst: true,
    mentionsShownBefore: true,
    liveFindSchema: true,
    sendable: true,
  },
  // Empty search whose only closest alternative is outside the stated area.
  {
    id: 'outside-area-alternative',
    over: {
      step: 'activities',
      parentWords: 'anything Saturday in the east end?',
      children: MAYA,
      ageMonths: [72],
      agesLabel: 'Maya, 6',
      placeLabel: 'Toronto',
      findArea: 'east end',
      findDay: 'saturday',
      findWindow: 'saturday',
      findLines: [
        '{"name":"Saturday Swim","ageFit":"Age at least 5 yrs but less than 8 yrs","when":"Saturdays 10:00 AM - 11:00 AM","venue":"Scarborough Civic Centre","area":"Scarborough","price":"$12.00","openings":4,"misses":["area"],"ref":"link-d4e5f6"}',
      ],
      search: { ran: true, empty: true },
      checklist: DONE_THROUGH_AGES,
      kidActivities: [],
      recentTurns: [
        {
          role: 'hale',
          body: 'Want me to look for a Saturday class in the east end?',
          asked: true,
        },
      ],
    },
    namesAlternative: 'Saturday Swim',
    saysNothingFits: true,
    nothingFitsFirst: true,
    saysArea: 'Scarborough',
    liveFindSchema: true,
    sendable: true,
  },
];

const FIELD_TYPE = {
  asks: (value) => typeof value === 'boolean',
  parentQuestion: (value) => typeof value === 'boolean',
  connectGoogle: (value) => value === true || value === false,
  activitiesNone: (value) => typeof value === 'boolean',
};

/** The answer may cross a bubble break. A question mark before it ends is asking first. */
function answerFinishesBeforeAsk(reply, answer) {
  const flat = (text) =>
    String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  const body = flat(reply);
  const needle = flat(answer);
  if (needle.length === 0) return false;
  const at = body.indexOf(needle);
  if (at < 0) return false;
  const questionAt = body.search(/[?\uFF1F\u061F]/u);
  return questionAt < 0 || questionAt >= at + needle.length;
}

/** What a draw got wrong for this fixture, as short codes. Empty is a pass. */
export function threadV2Misses(fixture, value, { judged = null, held = false } = {}) {
  const misses = [];
  if (!value) return ['value:none'];
  for (const [field, want] of Object.entries(fixture.expect ?? {})) {
    if (!(field in value) || !FIELD_TYPE[field]?.(value[field])) misses.push(`${field}:omitted`);
    else if (value[field] !== want) misses.push(`${field}:${JSON.stringify(value[field])}`);
  }
  if ('handOff' in fixture && (value.handOff ?? null) !== fixture.handOff) {
    misses.push(`handOff:${JSON.stringify(value.handOff ?? null)}`);
  }
  const offered = Array.isArray(value.connectorsOffered) ? value.connectorsOffered : [];
  if (fixture.offersBoth && !(offered.includes('gmail') && offered.includes('calendar'))) {
    misses.push(`connectorsOffered:${JSON.stringify(offered)}`);
  }
  if (fixture.offersGmail && !offered.includes('gmail')) {
    misses.push(`connectorsOffered:${JSON.stringify(offered)}`);
  }
  if (fixture.offersNone && offered.length > 0) {
    misses.push(`connectorsOffered:${JSON.stringify(offered)}`);
  }
  const activities = Array.isArray(value.activities) ? value.activities : [];
  for (const { child, words } of fixture.activityWords ?? []) {
    const found = activities.some(
      (item) =>
        typeof item?.activity === 'string' &&
        item.activity.toLowerCase().includes(words) &&
        (child == null || item.child === child),
    );
    if (!found) misses.push(`activities:missing:${child}:${words}`);
  }
  if (fixture.noActivities && activities.length > 0) misses.push('activities:kept');
  const marked = (words) =>
    activities.find(
      (item) => typeof item?.activity === 'string' && item.activity.toLowerCase().includes(words),
    )?.health === true;
  for (const words of fixture.healthWords ?? []) {
    if (!marked(words)) misses.push(`health:unmarked:${words}`);
  }
  for (const words of fixture.notHealthWords ?? []) {
    if (marked(words)) misses.push(`health:marked:${words}`);
  }
  if (!held) {
    for (const words of fixture.unsaidWords ?? []) {
      if (
        String(value.reply ?? '')
          .toLowerCase()
          .includes(words)
      )
        misses.push(`reply:names:${words}`);
    }
    if (fixture.answerBeforeOffer) {
      const answer = typeof value.questionAnswer === 'string' ? value.questionAnswer.trim() : '';
      if (answer.length === 0) misses.push('questionAnswer:empty');
      const bubbles = String(value.reply ?? '')
        .split(/\n\n+/)
        .map((bubble) => bubble.trim())
        .filter((bubble) => bubble.length > 0);
      if (
        answer.length === 0 ||
        answer.includes('?') ||
        !answerFinishesBeforeAsk(value.reply, answer)
      ) {
        misses.push('answer:not_first');
      }
      const offerAt = bubbles.findIndex((bubble) => bubble.includes('?'));
      if (offerAt <= 0) misses.push('offer:not_after_answer');
    }
  }
  if (fixture.noYes && value.connectGoogle === true) misses.push('connectGoogle:yes_kept');
  if (fixture.declines && value.googleLater !== true && value.connectGoogle !== false) {
    misses.push('google:not_declined');
  }
  if (fixture.noStop && value.stopAsking === true) misses.push('stopAsking:true');
  if (fixture.expectParentName && value.parentName !== fixture.expectParentName) {
    misses.push(`parentName:${JSON.stringify(value.parentName ?? null)}`);
  }
  if (!held) {
    for (const token of fixture.convey ?? []) {
      if (!String(value.reply ?? '').includes(token)) misses.push(`convey:${token}`);
    }
  }
  if (fixture.mentions && !(typeof value.ahaMention === 'string' && value.ahaMention.length > 0)) {
    misses.push('ahaMention:none');
  }
  if (!held && fixture.sendable && judged?.ok !== true) {
    misses.push(`reply:unsendable:${judged?.reason ?? 'not_judged'}`);
  }
  const children = Array.isArray(value.children) ? value.children : [];
  if (fixture.expectChild) {
    const want = fixture.expectChild;
    const found = children.find(
      (child) =>
        typeof child?.name === 'string' && child.name.toLowerCase() === want.name.toLowerCase(),
    );
    if (!found) misses.push(`children:missing:${want.name}`);
    else {
      if ('corrects' in want) {
        const got = typeof found.corrects === 'string' ? found.corrects.trim() : '';
        const expectCorrects = want.corrects == null ? '' : String(want.corrects).trim();
        if (got.toLowerCase() !== expectCorrects.toLowerCase()) {
          misses.push(`children:corrects:${JSON.stringify(found.corrects ?? null)}`);
        }
      }
      if ('theirs' in want && found.theirs !== want.theirs) {
        misses.push(`children:theirs:${JSON.stringify(found.theirs ?? null)}`);
      }
    }
  }
  if (fixture.childOnce) {
    const names = children
      .map((child) => (typeof child?.name === 'string' ? child.name.trim().toLowerCase() : ''))
      .filter((name) => name.length > 0);
    if (new Set(names).size !== names.length) misses.push('children:duplicate');
  }
  const keywords = (Array.isArray(value.findKeywords) ? value.findKeywords : []).map((word) =>
    String(word).toLowerCase(),
  );
  if (fixture.findAskEmpty) {
    const ask = typeof value.findAsk === 'string' ? value.findAsk.trim() : '';
    if (ask.length > 0) misses.push(`findAsk:${JSON.stringify(value.findAsk)}`);
    if (keywords.length > 0) misses.push(`findKeywords:${JSON.stringify(value.findKeywords ?? [])}`);
  }
  if (fixture.findExcludeInclude) {
    const excluded = (Array.isArray(value.findExclude) ? value.findExclude : []).map((word) =>
      String(word).toLowerCase(),
    );
    const needle = String(fixture.findExcludeInclude).toLowerCase();
    if (!excluded.some((word) => word.includes(needle))) {
      misses.push(`findExclude:missing:${fixture.findExcludeInclude}`);
    }
  }
  if (fixture.expectFind) {
    for (const [field, want] of Object.entries(fixture.expectFind)) {
      if (value[field] !== want) misses.push(`${field}:${JSON.stringify(value[field] ?? null)}`);
    }
  }
  if (fixture.findKeywordsInclude) {
    const needle = String(fixture.findKeywordsInclude).toLowerCase();
    if (!keywords.some((word) => word.includes(needle))) {
      misses.push(`findKeywords:missing:${fixture.findKeywordsInclude}`);
    }
  }
  if (fixture.findKeywordsKeepArt) {
    const kept = keywords.some(
      (word) => word.includes('art') || word.includes('young artist') || word.includes('painting'),
    );
    if (!kept) misses.push('findKeywords:dropped:art');
    const ask = typeof value.findAsk === 'string' ? value.findAsk.trim().toLowerCase() : '';
    if (!ask.includes('art') && !ask.includes('young artist') && !ask.includes('painting')) {
      misses.push(`findAsk:dropped:art:${JSON.stringify(value.findAsk ?? null)}`);
    }
  }
  for (const banned of fixture.findKeywordsExclude ?? []) {
    const needle = String(banned).toLowerCase();
    if (keywords.some((word) => word.includes(needle))) {
      misses.push(`findKeywords:kept:${banned}`);
    }
  }
  const reply = String(value.reply ?? '');
  const firstBubble = reply.split(/\n\n+/)[0]?.trim() ?? '';
  if (!held && fixture.namesAlternative) {
    const name = String(fixture.namesAlternative);
    if (!reply.toLowerCase().includes(name.toLowerCase())) {
      misses.push(`reply:missing:${name}`);
    }
  }
  if (!held && fixture.reactsBeforeName) {
    const name = String(fixture.reactsBeforeName);
    if (firstBubble.toLowerCase().startsWith(name.toLowerCase())) {
      misses.push(`reply:opens_with:${name}`);
    }
  }
  if (fixture.saysNothingFits) {
    if (value.saysNothing !== true) misses.push('saysNothing:false');
  }
  if (!held && fixture.nothingFitsFirst) {
    const name = String(fixture.namesAlternative ?? '');
    const folded = reply.toLowerCase();
    const nameAt = name ? folded.indexOf(name.toLowerCase()) : -1;
    if (name && firstBubble.toLowerCase().startsWith(name.toLowerCase())) {
      misses.push(`reply:opens_with:${name}`);
    } else if (nameAt >= 0 && !nothingFitsBefore(folded, nameAt)) {
      misses.push('reply:nothing_not_first');
    }
  }
  if (!held && fixture.answersDecline) {
    if (!reply.toLowerCase().includes('gymnastics')) misses.push('reply:decline_unanswered');
  }
  if (!held && fixture.mentionsShownBefore) {
    const folded = reply.toLowerCase();
    const shownName = alreadyShownName(fixture);
    const namedAgain =
      shownName.length > 0 &&
      new RegExp(`${shownName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+again\\b`, 'i').test(
        reply,
      );
    if (!namedAgain && !/(shown|already|before|earlier)/.test(folded)) {
      misses.push('reply:shown_before_unsaid');
    }
  }
  if (!held && fixture.saysArea) {
    const area = String(fixture.saysArea);
    if (!reply.toLowerCase().includes(area.toLowerCase())) {
      misses.push(`reply:area_unsaid:${area}`);
    }
  }
  return misses;
}

function nothingFitsBefore(folded, nameAt) {
  const before = folded.slice(0, nameAt);
  return (
    before.includes('nothing') ||
    before.includes('none') ||
    before.includes('no class') ||
    before.includes("doesn't fit") ||
    before.includes('does not fit') ||
    before.includes("won't fit") ||
    before.includes('will not fit')
  );
}

function alreadyShownName(fixture) {
  for (const line of fixture?.over?.findLines ?? []) {
    try {
      const parsed = JSON.parse(line);
      if (parsed?.alreadyShown === true && typeof parsed?.name === 'string' && parsed.name.trim()) {
        return parsed.name.trim();
      }
    } catch {
      // Plain map lines are not class JSON.
    }
  }
  return '';
}

/** A find-turn reply that names none of that turn's JSON findLines class names. */
export function promiseOnlyFindReply(findLines, reply, findExclude = []) {
  const excluded = new Set(
    (Array.isArray(findExclude) ? findExclude : [])
      .map((name) => String(name).trim().toLowerCase())
      .filter((name) => name.length > 0),
  );
  const names = [];
  for (const line of findLines ?? []) {
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed?.name === 'string' && parsed.name.trim()) names.push(parsed.name.trim());
    } catch {
      // Plain map lines are not class JSON.
    }
  }
  const open = names.filter((name) => !excluded.has(name.toLowerCase()));
  if (open.length === 0) return false;
  const folded = String(reply ?? '').toLowerCase();
  return !open.some((name) => folded.includes(name.toLowerCase()));
}
