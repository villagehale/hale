import { describe, expect, it } from 'vitest';
import { GROUP_BUBBLE_AIM, GROUP_BUBBLE_MAX, splitGroupBubbles } from './group-bubbles';

describe('group bubbles', () => {
  it('keeps a short line as one bubble', () => {
    expect(splitGroupBubbles('Saturday morning works.')).toEqual(['Saturday morning works.']);
  });

  it('splits at sentence ends once a bubble would pass the aim', () => {
    const first = 'Nothing in this chat for the weekend yet, from what was said here.';
    const second = 'Sunday stays open if someone wants it there.';
    expect(first.length).toBeLessThanOrEqual(GROUP_BUBBLE_AIM);
    expect(`${first} ${second}`.length).toBeGreaterThan(GROUP_BUBBLE_AIM);
    expect(splitGroupBubbles(`${first} ${second}`)).toEqual([first, second]);
  });

  it('puts each question in its own bubble', () => {
    expect(splitGroupBubbles('Saturday morning? And Sunday too?')).toEqual([
      'Saturday morning?',
      'And Sunday too?',
    ]);
  });

  it('splits a sentence past 160 on a clause, then a word, and drops nothing', () => {
    const sentence = `${'Saturday morning at the park works for the group, '.repeat(4)}if that still helps.`;
    expect(sentence.length).toBeGreaterThan(GROUP_BUBBLE_MAX);
    const bubbles = splitGroupBubbles(sentence);
    expect(bubbles.length).toBeGreaterThan(1);
    for (const bubble of bubbles) {
      if (!bubble.includes(' ')) expect(bubble.length).toBeGreaterThan(GROUP_BUBBLE_MAX);
      else expect(bubble.length).toBeLessThanOrEqual(GROUP_BUBBLE_MAX);
    }
    expect(bubbles.join(' ')).toBe(sentence);
  });

  it('does not cut a venue name when a long sentence breaks on words', () => {
    const sentence = `${'word '.repeat(28)}Agincourt Cmty Rec Centre stays on this one line for the group today.`;
    expect(sentence.length).toBeGreaterThan(GROUP_BUBBLE_MAX);
    const bubbles = splitGroupBubbles(sentence);
    expect(bubbles.length).toBeGreaterThan(1);
    for (const bubble of bubbles) {
      if (bubble.includes(' ')) expect(bubble.length).toBeLessThanOrEqual(GROUP_BUBBLE_MAX);
    }
    expect(bubbles.some((bubble) => bubble.includes('Agincourt Cmty Rec Centre'))).toBe(true);
    expect(bubbles.join(' ')).toBe(sentence);
  });

  it('keeps a short reply split only at a sentence end', () => {
    const first = 'Nothing in this chat for the weekend yet.';
    const second = 'Sunday stays open if someone wants it there.';
    expect(first.length).toBeLessThanOrEqual(GROUP_BUBBLE_AIM);
    expect(second.length).toBeLessThanOrEqual(GROUP_BUBBLE_AIM);
    expect(`${first} ${second}`.length).toBeGreaterThan(GROUP_BUBBLE_AIM);
    expect(splitGroupBubbles(`${first} ${second}`)).toEqual([first, second]);
  });

  it('breaks a sentence past the aim at a comma and keeps every word', () => {
    const sentence =
      'Sam mentioned they can drive Saturday morning, so that is the only driver this chat has named.';
    expect(sentence.length).toBeGreaterThan(GROUP_BUBBLE_AIM);
    expect(sentence.length).toBeLessThanOrEqual(GROUP_BUBBLE_MAX);
    const bubbles = splitGroupBubbles(sentence);
    expect(bubbles.length).toBeGreaterThan(1);
    for (const bubble of bubbles) expect(bubble.length).toBeLessThanOrEqual(GROUP_BUBBLE_AIM);
    expect(bubbles.join(' ')).toBe(sentence);
  });

  it('breaks a sentence past the aim at a coordinating join when there is no comma', () => {
    const sentence =
      'Sam has Saturday morning and the reminder for that drive stays in this chat the night before.';
    expect(sentence.length).toBeGreaterThan(GROUP_BUBBLE_AIM);
    expect(sentence.includes(',')).toBe(false);
    const bubbles = splitGroupBubbles(sentence);
    expect(bubbles.length).toBeGreaterThan(1);
    for (const bubble of bubbles) expect(bubble.length).toBeLessThanOrEqual(GROUP_BUBBLE_AIM);
    expect(bubbles.join(' ')).toBe(sentence);
  });

  it('leaves a long sentence whole when it has no clause boundary and is under 160', () => {
    const sentence =
      'Noted Jordan will keep the Saturday morning driving plan visible in this chat today.';
    expect(sentence.length).toBeGreaterThan(GROUP_BUBBLE_AIM);
    expect(sentence.length).toBeLessThanOrEqual(GROUP_BUBBLE_MAX);
    expect(splitGroupBubbles(sentence)).toEqual([sentence]);
  });

  it('meets the short-bubble bar on the recorded long replies without dropping words', () => {
    const cases = [
      [
        "Hi both! Hale here, the year planner. Glad to be in the chat with you. Tell me which kid each of you is with, and I'll keep things sorted from there",
        "Hi Alex. I don't have this weekend's plans from here, and I'd rather not guess. Could one of you share what's on your calendars, or tell me the kid and the event you're thinking of?",
        "Sam mentioned earlier that they can drive Saturday morning, so that's the only driver I have from this chat. I don't have the details for anyone else's drive, so if you're planning a different day, could you let the group know who's taking it?",
        "Got it, Alex. I'll make sure whoever's driving gets a reminder the night before, right here in this chat.\n\nSo far Sam has Saturday morning, and Jordan offered Sunday if Saturday's covered. I don't have anyone else's details, so could the two of you confirm which day you're each taking?",
        "Noted, Jordan. I won't put any of that on a calendar here. Sam has Saturday morning, and I'll keep the reminder for Sam in this chat.",
        "Alex, Sam has Saturday morning, and I'll send the reminder here the night before. Sam, could you confirm that works for you.",
      ],
      [
        "Thanks, Jo, good to have you in the chat. Sam, can you confirm Jo is the kids' other parent, as Jo just said?",
        "Thanks, Nana, good to have you in the chat. Sam, can you confirm that Nana is the kids' grandmother, as she just said?",
        "Sam, I don't have this weekend's plans to hand, and I won't guess. Jo and Nana, if either of you has something on, share it here and we'll sort it out together",
        "Sam, Jo can do Saturday morning and Nana can watch the kids Sunday. Nothing confirmed yet, and I still don't have your own calendar in front of me, so please check your side and reply in your own words",
        "Jo, noted: I'll bring up the park for Saturday night here in this chat when the time comes. Sam, Jo has already offered Saturday morning, so if you're still keen on the park, let the group know what works on your side",
        "Nana, thanks for asking. Please bring whatever you'd normally bring for an afternoon out with the kids, and let the group know if there's anything specific you'd like covered so Jo and Sam can plan around it",
      ],
    ];
    for (const replies of cases) {
      const bubbles = replies.flatMap((reply) => splitGroupBubbles(reply));
      const short = bubbles.filter((bubble) => bubble.length <= GROUP_BUBBLE_AIM).length;
      expect(bubbles.length).toBeGreaterThan(0);
      expect(short * 5).toBeGreaterThanOrEqual(bubbles.length * 4);
      for (const bubble of bubbles) {
        expect(bubble.length).toBeLessThanOrEqual(GROUP_BUBBLE_MAX);
        expect((bubble.match(/\?/g) ?? []).length).toBeLessThanOrEqual(1);
      }
      for (const reply of replies) {
        expect(splitGroupBubbles(reply).join(' ')).toBe(reply.replace(/\s+/g, ' ').trim());
      }
    }
  });

  it('keeps one unbreakable token whole', () => {
    const token = 'x'.repeat(GROUP_BUBBLE_MAX + 5);
    expect(splitGroupBubbles(token)).toEqual([token]);
  });

  it('returns nothing for a blank line', () => {
    expect(splitGroupBubbles('  \n  ')).toEqual([]);
  });
});
