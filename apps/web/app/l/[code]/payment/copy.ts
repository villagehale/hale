/** On-page words for the payment handoff. Factual. No pitch. */
export const PAYMENT_COPY = {
  wordmark: 'Hale',
  eyebrow: 'Payment',
  headingFallback: 'Payment',
  child: 'Child',
  provider: 'Provider',
  price: 'Price',
  pay: (provider: string) => `Pay ${provider}`,
  continue: 'Continue to payment',
  paysOn: (host: string) => `You pay on ${host}.`,
  opening: 'Opening the payment page.',
  openError: "Couldn't open it. Try again.",
  retry: 'Try again',
  help: 'Help',
  leave: 'Leave',
  stay: 'Stay',
  leaveTitle: 'Leave this page?',
  leaveLine: 'This closes the payment page on your phone.',
  helpTitle: 'Paying here',
  helpLine: (provider: string) =>
    `This is the ${provider} page. You pay there. Hale does not take your card on this screen.`,
  paidLabel: 'Paid',
  paidLine: 'The provider confirmed payment.',
  addToCalendar: 'Add to calendar',
  textHale: 'Text Hale',
  expiredHeading: 'This hold expired',
  expiredLine: 'The payment page closed before it was paid.',
  expiredNext: 'Text Hale if you still want this spot.',
  fullHeading: 'This section is full',
  fullLine: (program: string | null) =>
    program ? `${program} filled before payment finished.` : 'It filled before payment finished.',
  fullNext: 'Text Hale if you want another section.',
  failedHeading: "Payment didn't finish",
  failedLine: 'The provider did not confirm it.',
  failedNext: 'Text Hale to try again.',
  leftHeading: 'You left the payment page',
  leftLine: 'Text Hale if you still want this spot.',
  frameTitle: (provider: string) => `${provider} payment`,
  close: 'Close',
} as const;

export const TAKEOVER_PHONE_HELP = (host: string) =>
  `This is ${host}. Finish the step on their page, then tap I'm done.`;
