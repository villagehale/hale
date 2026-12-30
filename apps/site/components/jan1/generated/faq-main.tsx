import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { familyPrice, textPriceLabel } from '~/lib/jan1/family-pricing';
import { jan1Copy } from '../copy';
import { TextCta } from '../text-cta';

export function Jan1FaqMain({
  locale,
  smsNumber,
  prefill,
  source = null,
  currency,
}: {
  locale: Locale;
  smsNumber: string;
  prefill: string;
  source?: string | null;
  currency: import('@hale/types').BillingCurrency;
}) {
  const c = (english: string) => jan1Copy(locale, english);
  const h = (path: string) => localeHref(locale, path);
  return (
    <main id="main" className="sub-main sub-main-v4">
      <section className="sub-hero sub-hero-v4 band-yellow">
        <div className="wrap sub-hero-grid">
          <div className="sub-hero-copy">
            <p className="hand-note">{c('questions')}</p>
            <h1>
              {locale === 'en' ? (
                <>
                  Is Hale right <br className="v10-desktop" />
                  for your family?
                </>
              ) : (
                c('Is Hale right for your family?')
              )}
            </h1>
            <p className="sub-lead">
              {c(
                'Straight answers about what Hale does, what it costs and how your family’s data is handled.',
              )}
            </p>
          </div>
          <div className="sub-art sub-art-chat">
            <div className="sub-phone">
              <div className="sub-phone-scale">
                <div
                  className="iphone"
                  role="img"
                  aria-label={c('Example iMessage conversation with Hale')}
                >
                  <span className="phone-key key-action" />
                  <span className="phone-key key-up" />
                  <span className="phone-key key-down" />
                  <span className="phone-key key-power" />
                  <div className="iphone-screen">
                    <div className="ios-status">
                      <span className="ios-time">9:41</span>
                      <span className="ios-island">
                        <i />
                      </span>
                      <span className="ios-icons" aria-hidden="true">
                        <svg
                          aria-hidden="true"
                          width="18"
                          height="12"
                          viewBox="0 0 18 12"
                          fill="currentColor"
                        >
                          <rect x="0" y="7" width="3" height="5" rx="1" />
                          <rect x="4.5" y="5" width="3" height="7" rx="1" />
                          <rect x="9" y="2.5" width="3" height="9.5" rx="1" />
                          <rect x="13.5" y="0" width="3" height="12" rx="1" />
                        </svg>
                        <svg
                          aria-hidden="true"
                          width="24"
                          height="12"
                          viewBox="0 0 24 12"
                          fill="none"
                        >
                          <rect
                            x="1"
                            y="1"
                            width="19"
                            height="10"
                            rx="2.5"
                            stroke="currentColor"
                            strokeWidth="1.3"
                          />
                          <rect x="3" y="3" width="15" height="6" rx="1.2" fill="currentColor" />
                          <rect
                            x="21.5"
                            y="4"
                            width="1.8"
                            height="4"
                            rx="0.9"
                            fill="currentColor"
                          />
                        </svg>
                      </span>
                    </div>
                    <div className="ios-contact">
                      <span className="ios-back" aria-hidden="true">
                        <svg
                          aria-hidden="true"
                          width="10"
                          height="18"
                          viewBox="0 0 10 18"
                          fill="none"
                        >
                          <path
                            d="M8.5 1.5L1.5 9L8.5 16.5"
                            stroke="currentColor"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </span>
                      <div className="ios-person">
                        <img src="/jan1/assets/hale-logo.jpeg" alt={c('Hale')} />
                        <span>{c('Hale')}</span>
                      </div>
                      <span className="ios-video" aria-hidden="true">
                        <svg
                          aria-hidden="true"
                          width="20"
                          height="14"
                          viewBox="0 0 20 14"
                          fill="none"
                        >
                          <rect
                            x="1"
                            y="1.5"
                            width="12.5"
                            height="11"
                            rx="2.5"
                            stroke="currentColor"
                            strokeWidth="1.6"
                          />
                          <path
                            d="M14 5.2L19 2.5V11.5L14 8.8V5.2Z"
                            stroke="currentColor"
                            strokeWidth="1.6"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </span>
                    </div>
                    <div className="ios-conversation">
                      <p className="ios-date">{c('iMessage · Today 9:41 AM')}</p>
                      <div className="ios-thread">
                        <div className="ios-msg me">
                          <div className="ios-bubble">{c('Where does Hale work?')}</div>
                        </div>
                        <div className="ios-msg hale">
                          <img className="ios-sender" src="/jan1/assets/hale-logo.jpeg" alt="" />
                          <div className="ios-bubble">
                            {c(
                              'In the US and Canada. Hale works by iMessage and regular text on a US or Canadian phone number.',
                            )}
                          </div>
                        </div>
                        <div className="ios-msg me">
                          <div className="ios-bubble">{c('Do I need an app or an account?')}</div>
                        </div>
                        <div className="ios-msg hale">
                          <img className="ios-sender" src="/jan1/assets/hale-logo.jpeg" alt="" />
                          <div className="ios-bubble">
                            {c('No. Hale works in iMessage and regular texts.')}
                          </div>
                        </div>
                        <div className="ios-msg me">
                          <div className="ios-bubble">
                            {c('Does Hale book or register for me?')}
                          </div>
                        </div>
                        <div className="ios-msg hale">
                          <img className="ios-sender" src="/jan1/assets/hale-logo.jpeg" alt="" />
                          <div className="ios-bubble">
                            {c('With your ok. You say yes, and you pay.')}
                          </div>
                        </div>
                        <div className="ios-msg me">
                          <div className="ios-bubble">{c('Is my co-parent on it?')}</div>
                          <span className="ios-delivered">{c('Delivered')}</span>
                        </div>
                        <div className="ios-msg hale">
                          <img className="ios-sender" src="/jan1/assets/hale-logo.jpeg" alt="" />
                          <div className="ios-bubble">
                            {c('Yes. Same plan, on their own phone.')}
                          </div>
                        </div>
                      </div>
                    </div>
                    <div className="ios-compose" aria-hidden="true">
                      <span className="ios-plus">+</span>
                      <div className="ios-field">
                        <span>{c('iMessage')}</span>
                      </div>
                    </div>
                    <span className="ios-home" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
      <section className="sub-section">
        <div className="wrap faq-layout">
          <nav className="faq-jump" aria-label={c('FAQ sections')}>
            <span className="hand-note">{c('jump to')}</span>
            <a href="#g0">{c('Getting started')}</a>
            <a href="#g1">{c('Group chats')}</a>
            <a href="#g2">{c('What Hale does')}</a>
            <a href="#g3">{c('Cost')}</a>
            <a href="#g4">{c('Privacy and safety')}</a>
          </nav>
          <div className="faq-groups">
            <div className="faq-group" id="g0">
              <h2 className="faq-group-title">{c('Getting started')}</h2>
              <div className="faq-list">
                <details className="faq-item">
                  <summary>{c('What is Hale?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'Hale is an AI family agent. Hale finds swim, skating, art and camp spots that fit. You say yes, Hale fills in the registration and puts it on your calendar. You just tap to pay.',
                      )}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('Who is Hale for?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'Parents and caregivers with kids from newborn to 18, plus the co-parents and other parents they plan with.',
                      )}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('Where does Hale work?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'In the US and Canada. Hale works by iMessage and regular text on a US or Canadian phone number.',
                      )}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('How do I start?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'Text the number. Hale asks where you are and how old the kids are, then shows you what’s on this week. Anything else it asks for later, only when it needs it. The only texts you’ll get without texting first: a sign-in code you asked for on our site, or a party reminder you signed up for as a guest.',
                      )}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('Do I need an app or an account?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'No. Hale works in iMessage and regular texts. To connect Google, you open a web page, and it may ask for a code Hale texts you. You can also look back at what Hale has sent.',
                      )}
                    </p>
                  </div>
                </details>
              </div>
            </div>
            <div className="faq-group" id="g1">
              <h2 className="faq-group-title">{c('Group chats')}</h2>
              <div className="faq-list">
                <details className="faq-item">
                  <summary>{c('Can Hale join our group chat?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'Yes, on iMessage. Add Hale to a group you already have: your co-parent, the carpool, other parents from the class. An MMS or Android group cannot add this number, so start a new group with Hale there. Ask in the chat and Hale answers there.',
                      )}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('What does Hale do in a group?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'Gets families to a time that works, tracks who’s in, and keeps the driver straight. Otherwise it stays quiet.',
                      )}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('What do other parents in the group see?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'Only what’s said in that chat. Nothing from your own calendar, inbox or 1:1 texts with Hale shows up in a group.',
                      )}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('Is my co-parent on it?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">{c('Yes. Same plan, on their own phone.')}</p>
                  </div>
                </details>
              </div>
            </div>
            <div className="faq-group" id="g2">
              <h2 className="faq-group-title">{c('What Hale does')}</h2>
              <div className="faq-list">
                <details className="faq-item">
                  <summary>{c('Does Hale book or register for me?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">{c('With your ok. You say yes, and you pay.')}</p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('What does Hale find?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'Swim, camps, drop-ins, library programs, rec classes and things to do this weekend, picked for your kids’ ages and where you live. Every find comes with the page it came from.',
                      )}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('Can I ask it other things?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'Anything. Sleep, a rainy-day idea, what’s open Monday. Hale looks it up live and answers in a line or two.',
                      )}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('How often will Hale text me?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'Mostly when you text it. Hale also texts on its own when something needs you, like a reminder, a date that moved, a spot that opened or an empty weekend it can help fill. It decides each time, keeps it short, and stops when you tell it to, in any words.',
                      )}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('Will Hale tell me if a class is any good?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">{c('Not yet.')}</p>
                  </div>
                </details>
              </div>
            </div>
            <div className="faq-group" id="g3">
              <h2 className="faq-group-title">{c('Cost')}</h2>
              <div className="faq-list">
                <details className="faq-item">
                  <summary>{c("What's the cost?")}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c('The paid plan is Family. Full refund anytime if it’s not for you.')}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('What does Family cost?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'Family is {annual} or {monthly}, in {currency}. You can also start by texting Hale at {text}. Full refund anytime if it’s not for you.',
                      )
                        .replace('{annual}', familyPrice(currency).annualLabel)
                        .replace('{monthly}', familyPrice(currency).monthlyLabel)
                        .replace('{currency}', currency)
                        .replace('{text}', textPriceLabel())}
                    </p>
                    <p>
                      <a href={h('/pricing')}>{c('See Family pricing.')}</a>
                    </p>
                  </div>
                </details>
              </div>
            </div>
            <div className="faq-group" id="g4">
              <h2 className="faq-group-title">{c('Privacy and safety')}</h2>
              <div className="faq-list">
                <details className="faq-item">
                  <summary>{c('What happens to our data?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'We don’t sell your data. When you buy a plan, Meta gets a hashed email and phone, your IP, browser type and its click cookies, only to measure our ads. Tell Hale to stop texting, in any words, and it stops right away. Our ',
                      )}
                      <a className="hs-link" href={h('/privacy')}>
                        {c('privacy policy')}
                      </a>
                      {c(' covers what Hale keeps and why, and how to have it deleted.')}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('Is Hale a person?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'No, and it never pretends to be. Hale is built by Village Hale Technologies Inc., a parent-founded company. Write to ',
                      )}
                      <a className="hs-link" href="mailto:aloha@villagehale.com">
                        {c('aloha@villagehale.com')}
                      </a>
                      {c(' and a real person reads it.')}
                    </p>
                  </div>
                </details>
                <details className="faq-item">
                  <summary>{c('Is Hale official?')}</summary>
                  <div className="faq-a">
                    <p className="hs-p">
                      {c(
                        'Hale is independent. It isn’t run by a centre, a town, a region or a province. Every activity and sign-up date it finds comes with its source page, and if the two disagree, the source page wins. A date from your email does not include a link.',
                      )}
                    </p>
                  </div>
                </details>
              </div>
            </div>
          </div>
        </div>
      </section>
      <section className="sub-cta">
        <div className="wrap">
          <p className="hand-note">{c('say hi to hale')}</p>
          <h2>{c('Still wondering? Just ask.')}</h2>
          <p>{c('Text Hale your question. It answers in a line or two.')}</p>
          <TextCta
            className="btn btn-navy btn-lg"
            placement="faq"
            locale={locale}
            smsNumber={smsNumber}
            prefill={prefill}
            source={source}
          >
            {c('Text Hale')}
          </TextCta>
        </div>
      </section>
    </main>
  );
}
