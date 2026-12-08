/**
 * The ten lines one family was sent as a single bubble on 2026-12-07 10:23 America/Toronto.
 * Joined with a blank line between them, they are 2,005 characters. The review test feeds
 * these to today's send path; the shape tests say what a send may keep of them.
 */

export const BURST_TZ = 'America/Toronto';
/** The review that sent the burst. */
export const BURST_REVIEW = new Date('2026-12-07T15:23:06.212Z');

export interface BurstLine {
  key: string;
  kind: 'email_alert' | 'followup' | 'activity_followup';
  templateKey: string;
  queuedAt: string;
  what: string;
}

export const BURST_LINES: readonly BurstLine[] = [
  {
    key: 'email_alert:conn:msg-croque-1',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-19T14:29:56Z',
    what: "Heads up, your Google Calendar reminder came in this morning: Croque Matin is today from 10 to 11 AM at the Georgetown Branch, 9 Church Street. It's a drop-in French play and reading hour for little ones, so Sebby can come anytime during it.",
  },
  {
    key: 'email_alert:conn:msg-skate-1',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-19T15:00:30Z',
    what: "Heads up, your Google Calendar sent a reminder this morning that Sebby's Parent & Tot Skate is today, 10:30 to 11:20 AM at Mold-Masters SportsPlex, 221 Guelph St. Helmet required.",
  },
  {
    key: 'email_alert:conn:msg-dinner',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-19T15:36:04Z',
    what: "Got a booking email from Eventbrite this morning: you're all set for the EarlyON Holiday Dinner on Wednesday, Dec 2 at 5:00 PM, at 15 Wright Ave. Want me to add it to the calendar?",
  },
  {
    key: 'followup:activity:kidscut',
    kind: 'followup',
    templateKey: 'followup:activity',
    queuedAt: '2026-11-19T21:17:46Z',
    what: 'How did KidsCut with Anyone go? Hope it was an easy one!',
  },
  {
    key: 'followup:activity:haircut',
    kind: 'followup',
    templateKey: 'followup:activity',
    queuedAt: '2026-11-20T13:17:48Z',
    what: 'Hey! How did the kids haircut go?',
  },
  {
    key: 'email_alert:conn:msg-storytime-1',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-20T14:30:10Z',
    what: "Heads up, your Google Calendar reminded you this morning that Gellert Family Storytime is at 10 AM today at the Gellert Centre, 10241 8th Line, Georgetown. It runs till 10:30, and it's drop-in, no sign-up needed.",
  },
  {
    key: 'activity_followup:gymnastics',
    kind: 'activity_followup',
    templateKey: 'activity_followup:kept',
    queuedAt: '2026-11-21T13:18:52Z',
    what: 'Halton Hills Gymnastics Centre 的亲子班(18个月至3岁11个月,家长陪同,30分钟)--其官网称冬季班1月2日至4月1日上课,10月26日开始报名;我没能查到具体上课时间和课程价格,我会继续关注,有消息就发短信告诉你。其报名页还写明每人另收$55年度管理费,同一孩子报第二门课可享75折;另有一个选项,想了解可以随时在这个聊天里告诉我。\nhttps://www.haltonhillsgymnastics.com/index.php/preschool-kinderfun\nhttps://www.haltonhillsgymnastics.com/index.php/registration-info-and-policies',
  },
  {
    key: 'email_alert:conn:msg-storytime-2',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-21T14:30:26Z',
    what: "Heads up, your Google Calendar reminder this morning says Family Storytime is today at 10 AM, running till 10:30, at the Georgetown Branch, 9 Church Street. Drop-in, no registration needed, so Sebby's all set to just show up.",
  },
  {
    key: 'email_alert:conn:msg-skate-2',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-24T15:00:03Z',
    what: 'Parent & Tot Skate starts at 10:30 this morning at Mold-Masters SportsPlex, 221 Guelph St, and runs until 11:20. Your Google Calendar sent a reminder about it at 9:59.',
  },
  {
    key: 'email_alert:conn:msg-croque-2',
    kind: 'email_alert',
    templateKey: 'connector:email_alert',
    queuedAt: '2026-11-26T14:30:22Z',
    what: "Heads up, your Google Calendar reminder this morning is for Croque Matin, today 10 to 11 AM at the Georgetown Branch, 9 Church Street. It's a drop-in hour of French play and reading for little ones, so you can show up anytime. It overlaps Sebby's Parent & Tot Skate today, 10:30 to 11:20 AM at Mold-Masters SportsPlex, 221 Guelph St, so it'll be one or the other.",
  },
];

/** What the verbatim join put on the phone: one bubble, blank line between each line. */
export function burstBubble(): string {
  return BURST_LINES.map((line) => line.what).join('\n\n');
}
