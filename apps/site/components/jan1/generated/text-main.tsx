import { CopyNumberButton } from '~/components/copy-number';
import { LandingCta } from '~/components/landing-cta';
import { QrCode } from '~/components/qr-code';
import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { CONTACT_CARD_PATH } from '~/lib/contact-card';
import { buildSmsHref, displaySmsNumber } from '~/lib/text-entry';
import { jan1Copy } from '../copy';
import { TextCta } from '../text-cta';

export function Jan1TextMain({
  locale,
  smsNumber,
  prefill,
  source = null,
}: {
  locale: Locale;
  smsNumber: string;
  prefill: string;
  source?: string | null;
}) {
  const c = (english: string) => jan1Copy(locale, english);
  const h = (path: string) => localeHref(locale, path);
  const composerHref = smsNumber ? buildSmsHref(smsNumber, source, prefill, 'cross') : undefined;
  return (
    <main id="main" className="sub-main sub-main-v4">
      <section className="sub-hero sub-hero-v4 band-yellow text-hero">
        <div className="wrap sub-hero-grid">
          <div className="sub-hero-copy">
            <p className="hand-note">{c('text hale')}</p>
            <h1>
              {locale === 'en' ? (
                <>
                  Text Hale like <br className="v10-desktop" />
                  you’d text a friend.
                </>
              ) : (
                c('Text Hale like you’d text a friend.')
              )}
            </h1>
            <p className="sub-lead">
              {c('Your first message is already written. You send it, and Hale replies.')}
            </p>
            <div className="sub-hero-action">
              <TextCta
                className="btn btn-navy btn-lg"
                placement="text"
                locale={locale}
                smsNumber={smsNumber}
                prefill={prefill}
                source={source}
              >
                {c('Text Hale')}
              </TextCta>
              <p className="sub-fine">
                {c('Opens your messages with the first text ready to send.')}
              </p>
            </div>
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
                          <div className="ios-bubble">{prefill}</div>
                        </div>
                        <div className="ios-msg hale">
                          <img className="ios-sender" src="/jan1/assets/hale-logo.jpeg" alt="" />
                          <div className="ios-bubble">
                            {c(
                              "Hey, it's Hale. I find classes for your kids and can sign them up. Where are you?",
                            )}
                          </div>
                        </div>
                        <div className="ios-msg me">
                          <div className="ios-bubble">
                            {c('Anything for a 4-year-old this Saturday morning?')}
                          </div>
                        </div>
                        <div className="ios-msg hale">
                          <img className="ios-sender" src="/jan1/assets/hale-logo.jpeg" alt="" />
                          <div className="ios-bubble">
                            {c(
                              "Winter swim opens Tue. Sat 10am at the community pool fits Leo's level. Want me to sign him up?",
                            )}
                          </div>
                        </div>
                        <div className="ios-msg me">
                          <div className="ios-bubble">{c('yes')}</div>
                          <span className="ios-delivered">{c('Delivered')}</span>
                        </div>
                        <div className="ios-msg hale">
                          <img className="ios-sender" src="/jan1/assets/hale-logo.jpeg" alt="" />
                          <div className="ios-bubble">
                            {c(
                              'Form filled for Leo, Sat 10am. Tap below to pay $84 and lock his spot.',
                            )}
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
      <section className="sub-section text-laptop">
        <div className="wrap">
          <div className="paper-note laptop-qr">
            <div>
              <p className="hand-note">{c('on a laptop?')}</p>
              <p>
                {c(
                  'Scan the code with your phone’s camera, or copy the number and text it from your phone.',
                )}
              </p>
              {smsNumber ? <p className="laptop-number">{displaySmsNumber(smsNumber)}</p> : null}
              <div className="chip-row">
                {smsNumber ? (
                  <CopyNumberButton
                    number={smsNumber}
                    placement="text_entry"
                    label={c('Copy number')}
                  />
                ) : null}
                <LandingCta
                  event="save_contact_click"
                  href={CONTACT_CARD_PATH}
                  className="btn btn-paper"
                >
                  {c('Save to contacts')}
                </LandingCta>
              </div>
            </div>
            {composerHref ? (
              <QrCode value={composerHref} />
            ) : null}
          </div>
        </div>
      </section>
      <section className="sub-section">
        <div className="wrap">
          <div className="center-head">
            <p className="hand-note">{c('two ways to start')}</p>
            <h2 className="sec-title">{c('On your own, or in a group.')}</h2>
            <p className="sec-lead">
              {c(
                'Either way, text Hale to start. The only texts you’ll get without texting first: a sign-in code you asked for on our site, or a party reminder you signed up for as a guest.',
              )}
            </p>
          </div>
          <div className="two-notes">
            <div className="paper-note">
              <p className="hand-note">{c('01 · just you')}</p>
              <p>
                {c(
                  'Send the message above. Hale finds classes that fit, and signs them up when you say yes.',
                )}
              </p>
            </div>
            <div className="paper-note tilt-r">
              <p className="hand-note">{c('02 · with your co-parent or crew')}</p>
              <p>
                {c(
                  'On iMessage, add Hale to the group you already have, then say hi. An MMS or Android group cannot add Hale, so start a new group with Hale there. Hale answers in the group, for everyone.',
                )}
              </p>
            </div>
          </div>
          <div className="chip-row">
            <span>{c('No app')}</span>
            <span>{c('No account')}</span>
            <span>{c('Tell Hale to stop texting, in any words, and it stops right away.')}</span>
          </div>
        </div>
      </section>
      <section className="sub-cta">
        <div className="wrap">
          <p className="hand-note desktop-hide">{c('say hi to hale')}</p>
          <h2>{c('Say hi to Hale.')}</h2>
          <p>
            {c(
              'Standard message rates apply. Tell Hale to stop texting, in any words, and it stops right away. We don’t sell your data. See our ',
            )}
            <a href={h('/privacy')}>{c('privacy policy')}</a>.
          </p>
          <TextCta
            className="btn btn-navy btn-lg"
            placement="text"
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
