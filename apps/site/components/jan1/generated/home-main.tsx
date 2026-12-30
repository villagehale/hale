import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { familyPrice } from '~/lib/jan1/family-pricing';
import { H1_BRUSH, H1_LEAD } from '~/lib/site/narrative';
import { jan1Copy } from '../copy';
import { Jan1PlanGrid } from '../plan-grid';
import { TextCta } from '../text-cta';

export function Jan1HomeMain({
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
    <main id="main">
      <section className="hero">
        <div className="wrap hero-grid">
          <div className="hero-copy">
            <p className="hand-note">{c('meet hale, over text, no app')}</p>
            <h1>
              {c(H1_LEAD)}
              <br />
              <span className="hl">{c(H1_BRUSH)}</span>
            </h1>
            <p className="hero-sub">
              {c(
                'Swim, skating, art, camps, and city rec across the US and Canada. Handled in the text thread you already use.',
              )}
            </p>
            <div className="hero-cta-row">
              <TextCta
                className="btn btn-yellow"
                placement="home"
                locale={locale}
                smsNumber={smsNumber}
                prefill={prefill}
                source={source}
              >
                {c('Text Hale')}
              </TextCta>
              <a className="btn btn-paper" href="#how">
                {c('See how it works')}
              </a>
            </div>
          </div>
          <div className="hero-stage">
            <div className="hero-decor" aria-hidden="true">
              <svg
                className="hd hd-sun"
                data-doodle="sun"
                viewBox="0 0 120 120"
                fill="none"
                stroke="#031756"
                strokeWidth="3.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path
                  d="M60 35c16-1 26 11 25 26-1 16-12 26-27 25-15-1-25-12-24-27 1-14 11-23 26-24Z"
                  fill="#f7d44c"
                />
                <path d="M59 10l1 13M61 98l-1 13M10 61l13-1M97 59l13 1M24 23l9 10M88 88l10 9M22 96l11-10M88 33l10-11" />
              </svg>
              <svg
                className="hd hd-wave"
                data-doodle="wave"
                viewBox="0 0 120 120"
                fill="none"
                stroke="#031756"
                strokeWidth="3.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M8 83c6-8 17-5 24-17 9-16 17-37 40-43 22-6 39 9 34 26-4 15-24 17-31 6-5-9 3-18 10-13" />
                <path d="M65 60c-8 13-5 22 13 23 15 1 22-10 34-7" />
                <path d="M6 99c12-9 20 7 33-1s21 7 33-1 21 7 33-1c5-3 9-2 12-1" />
                <path d="M23 113c12-6 21 5 33 0s22 5 34-1" />
              </svg>
              <svg
                className="hd hd-ring"
                data-doodle="swim-ring"
                viewBox="0 0 120 120"
                fill="none"
                stroke="#031756"
                strokeWidth="3.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="60" cy="60" r="47" fill="#fffdf8" />
                <path
                  d="M43 15.2A47 47 0 0 1 77 15.2L67 40.3A21 21 0 0 0 53 40.3Z"
                  fill="#f7d44c"
                />
                <path
                  d="M104.8 43A47 47 0 0 1 104.8 77L79.7 67A21 21 0 0 0 79.7 53Z"
                  fill="#f7d44c"
                />
                <path
                  d="M77 104.8A47 47 0 0 1 43 104.8L53 79.7A21 21 0 0 0 67 79.7Z"
                  fill="#f7d44c"
                />
                <path
                  d="M15.2 77A47 47 0 0 1 15.2 43L40.3 53A21 21 0 0 0 40.3 67Z"
                  fill="#f7d44c"
                />
                <circle cx="60" cy="60" r="21" fill="#faf0c9" />
              </svg>
              <div className="hc-side hc-left">
                <div className="hc-photo hc-1">
                  <img src="/jan1/assets/photos/skate.jpg" alt="" />
                  <span>{c('skating')}</span>
                </div>
                <div className="hc-photo hc-2">
                  <img src="/jan1/assets/photos/craft.jpg" alt="" />
                  <span>{c('crafts')}</span>
                </div>
              </div>
              <div className="hc-side hc-right">
                <div className="hc-photo hc-4">
                  <img src="/jan1/assets/photos/art.jpg" alt="" />
                  <span>{c('art class')}</span>
                </div>
                <div className="hc-photo hc-5">
                  <img src="/jan1/assets/photos/stamp-music.jpg" alt="" />
                  <span>{c('music')}</span>
                </div>
              </div>
            </div>
            <div className="phone-wrap">
              <div className="phone-stage">
                <div
                  className="iphone"
                  role="img"
                  aria-label={c(
                    'Example iMessage conversation with Hale signing Leo up for winter swim after the parent replies yes',
                  )}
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
                        <div className="ios-msg hale">
                          <img className="ios-sender" src="/jan1/assets/hale-logo.jpeg" alt="" />
                          <div className="ios-bubble">
                            {c(
                              "Winter swim opens Tue. Sat 10am at the community pool fits Leo's level. Want me to sign him up?",
                            )}
                          </div>
                        </div>
                        <div className="ios-msg me" data-hero-step="0.6">
                          <div className="ios-bubble">{c('yes')}</div>
                          <span className="ios-delivered">{c('Delivered')}</span>
                        </div>
                        <div className="ios-msg hale ios-before-link" data-hero-step="1.6">
                          <span className="ios-typing" aria-hidden="true">
                            <i />
                            <i />
                            <i />
                          </span>
                          <img className="ios-sender" src="/jan1/assets/hale-logo.jpeg" alt="" />
                          <div className="ios-bubble">
                            {c(
                              ' Form filled for Leo, Sat 10am. Tap below to pay $84 and lock his spot. ',
                            )}
                          </div>
                        </div>
                        <div className="ios-msg hale ios-link-msg" data-hero-step="2.2">
                          <img className="ios-sender" src="/jan1/assets/hale-logo.jpeg" alt="" />
                          <div className="ios-link">
                            <img
                              className="ios-link-image"
                              src="/jan1/assets/photos/swim.jpg"
                              alt=""
                            />
                            <div className="ios-link-meta">
                              <strong>{c('Swimmer 3 · Leo')}</strong>
                              <span>{c('Community Pool · Sat 10:00 AM')}</span>
                              <span className="ios-link-action">{c('Tap to pay $84')}</span>
                            </div>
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
                <figure className="polaroid" aria-hidden="true">
                  <img src="/jan1/assets/photos/swim-boy.jpg" alt="" />
                  <figcaption>{c('Leo · Sat 10am swim')}</figcaption>
                </figure>
              </div>
            </div>
          </div>
        </div>
      </section>
      <section className="maggie-band" aria-label={c('Activities overview')}>
        <div className="wrap maggie-inner">
          <p className="hand-note">{c('one text thread, all year long')}</p>
          <h2 className="maggie-statement">
            <span className="act">
              <span className="mw">{c('Swim')}</span>

              <span className="inline-pic tilt-l">
                <img
                  src="/jan1/assets/photos/swim.jpg"
                  alt={c('A parent helping a child learn to swim')}
                />
              </span>
            </span>
            <span className="act">
              <span className="mw">{c('skating')}</span>

              <span className="inline-pic tilt-r">
                <img
                  src="/jan1/assets/photos/skate.jpg"
                  alt={c('Children ice skating at an outdoor rink')}
                />
              </span>
            </span>
            <span className="act">
              <span className="mw">{c('art')}</span>

              <span className="inline-pic tilt-l">
                <img src="/jan1/assets/photos/art.jpg" alt={c('Kids painting with watercolors')} />
              </span>
            </span>
            <span className="mw v10-mobile">{c('and')}</span>
            <span className="act">
              <span className="mw">
                <span className="v10-desktop">{c('and')} </span>
                {c('summer camps')}
              </span>

              <span className="inline-pic tilt-r">
                <img
                  src="/jan1/assets/photos/camp.jpg"
                  alt={c('Kids holding up a rainbow parachute at camp')}
                />
              </span>
            </span>
            <span className="mw">
              {c('sorted before your coffee ')}
              <span className="nb">{c('gets cold.')}</span>
            </span>
          </h2>
          <p className="maggie-sub">
            {c(
              'You already keep track of shoe sizes, snack days, and the missing mitten.  Let Hale chase the sign-ups.',
            )}
          </p>
        </div>
      </section>
      <section className="receipt-band" id="how">
        <div className="wrap receipt-grid">
          <div className="receipt-copy">
            <p className="hand-note">{c('how it works')}</p>
            <h2 className="sec-title">
              {c('You say yes.')}
              <br />
              {c('Hale fills the form.')}
            </h2>
            <p className="sec-lead">
              {c(
                'No new app, and no rec portal at 7 a.m. Hale only fills in a registration after you say yes, and paying is always your tap.',
              )}
            </p>
            <ol className="step-list">
              <li className="step-item">
                <span className="step-num">1</span>
                <div>
                  <strong>{c('Text where you live and their ages')}</strong>
                  <p>
                    {c('Hale looks through city rec, pools, rinks, studios, and camps nearby.')}
                  </p>
                </div>
              </li>
              <li className="step-item">
                <span className="step-num">2</span>
                <div>
                  <strong>{c('Reply yes to a class that fits')}</strong>
                  <p>{c('Hale fills in the registration and adds the dates to your week.')}</p>
                </div>
              </li>
              <li className="step-item">
                <span className="step-num">3</span>
                <div>
                  <strong>{c('Tap to pay and lock the spot')}</strong>
                  <p>
                    {c(
                      "Nothing is charged without you. Hale sends the payment link when it's ready.",
                    )}
                  </p>
                </div>
              </li>
            </ol>
          </div>
          <div className="slip-stage">
            <div className="slip-slot" aria-hidden="true" />
            <article
              className="class-slip"
              id="classSlip"
              aria-label={c("Example class slip for Leo's Saturday swim")}
            >
              <span className="slip-tape" aria-hidden="true" />
              <p className="slip-brand">{c('Hale · class slip')}</p>
              <h3 className="slip-class">{c('Swimmer 3 · Leo')}</h3>
              <dl className="slip-rows">
                <div>
                  <dt>{c('Where')}</dt>
                  <dd>{c('Community Pool')}</dd>
                </div>
                <div>
                  <dt>{c('When')}</dt>
                  <dd>{c('Sat 10:00 AM')}</dd>
                </div>
                <div>
                  <dt>{c('Starts')}</dt>
                  <dd>{c('Jan 16 · 8 weeks')}</dd>
                </div>
                <div>
                  <dt>{c('Status')}</dt>
                  <dd>{c('Form filled')}</dd>
                </div>
              </dl>
              <p className="slip-note">
                {c('Hale filled this in after your yes.')}
                <br />
                {c('Tap the link in your text to pay.')}
              </p>
              <div className="slip-pay-row">
                <span>{c('Pool fee, paid by you')}</span>
                <b>$84.00</b>
              </div>
              <span className="slip-stamp" aria-hidden="true">
                {c('yes!')}
              </span>
            </article>
            <p className="slip-caption hand-note">{c('example slip, printed after you say yes')}</p>
          </div>
        </div>
      </section>
      <section className="fridge-band" id="fridge">
        <div className="wrap">
          <div className="fridge-head">
            <p className="hand-note">{c('everything on the fridge')}</p>
            <h2 className="sec-title">
              {c('Every flyer, school email, and group chat.  Sorted into one week.')}
            </h2>
            <p className="sec-lead">
              {c('Send Hale a screenshot or connect your inbox, and the week stays straight.')}
            </p>
          </div>
          <div className="fridge-layout">
            <div
              className="fridge-collage"
              aria-label={c(
                'Example inputs: a swim flyer, a school email, a carpool chat, and a library note',
              )}
            >
              <article className="pin pin-flyer">
                <span className="magnet magnet-red" aria-hidden="true" />
                <img
                  src="/jan1/assets/photos/swim-boy.jpg"
                  alt={c('A smiling boy in the pool with a kickboard')}
                />
                <p className="pin-kicker">{c('Screenshot of a flyer')}</p>
                <h3>{c('Winter swim · Swimmer 3')}</h3>
                <p>{c('Community Pool · Saturdays 10:00 AM. Starts Jan 16.')}</p>
              </article>
              <article className="pin pin-email">
                <span className="magnet magnet-yellow" aria-hidden="true" />
                <p className="pin-kicker">{c("From Maya's school email")}</p>
                <h3>{c('Winter concert moved')}</h3>
                <p>
                  {c(
                    '"Hi families, the winter concert moved from Friday to Thursday at 6:00 PM in the gym."',
                  )}
                </p>
              </article>
              <article className="pin pin-chat">
                <span className="tape tape-chat" aria-hidden="true" />
                <p className="pin-kicker">{c('Group chat · Soccer carpool')}</p>
                <div className="mini-thread">
                  <div className="mini-m blue">{c("Can't do Tuesday pickup this week")}</div>
                  <div className="mini-m grey">{c("Tom: I'll grab both Tue. You do Thu?")}</div>
                  <div className="mini-m hale-m">
                    {c('Hale: Got it. Tom Tue, Mei Thu at 5:30.')}
                  </div>
                </div>
              </article>
              <article className="pin pin-sticky">
                <p className="pin-kicker">{c('Note on the fridge')}</p>
                <h3>{c('Library storytime')}</h3>
                <p>
                  {c('Leo · Wednesdays 9:30 AM')}
                  <br />
                  {c('down the street')}
                </p>
              </article>
              <figure className="pin pin-photo" aria-hidden="true">
                <span className="tape tape-photo" aria-hidden="true" />
                <img src="/jan1/assets/photos/library.jpg" alt="" />
                <figcaption>{c('storytime wed ♡')}</figcaption>
              </figure>
            </div>
            <div className="fridge-arrow" aria-hidden="true">
              <svg aria-hidden="true" width="70" height="40" viewBox="0 0 70 40" fill="none">
                <path
                  d="M3 12 C 22 30, 44 32, 64 20"
                  stroke="#14233C"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                />
                <path
                  d="M55 17 L64 20 L58 28"
                  stroke="#14233C"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span>{c('one week')}</span>
            </div>
            <div className="week-card" aria-label={c('Example tidy weekly calendar')}>
              <span className="week-clip" aria-hidden="true" />
              <div className="week-header">
                <h3>{c('This week')}</h3>
                <span className="week-shared">{c('shared with Alex')}</span>
              </div>
              <div className="week-rows">
                <div className="week-row">
                  <div className="week-day">
                    <span>{c('Mon')}</span>
                    <b>11</b>
                  </div>
                  <div className="week-info">
                    <strong>{c('Art class')}</strong>
                    <span>{c('Maya · 4:30 PM')}</span>
                  </div>
                  <span className="week-badge">{c('Alex driving')}</span>
                </div>
                <div className="week-row">
                  <div className="week-day">
                    <span>{c('Tue')}</span>
                    <b>12</b>
                  </div>
                  <div className="week-info">
                    <strong>{c('Soccer pickup')}</strong>
                    <span>{c('Noah, Lily · 5:30 PM')}</span>
                  </div>
                  <span className="week-badge">{c('Tom driving')}</span>
                </div>
                <div className="week-row">
                  <div className="week-day">
                    <span>{c('Wed')}</span>
                    <b>13</b>
                  </div>
                  <div className="week-info">
                    <strong>{c('Library storytime')}</strong>
                    <span>{c('Leo · 9:30 AM')}</span>
                  </div>
                  <span className="week-badge">{c('Drop-in')}</span>
                </div>
                <div className="week-row highlight">
                  <div className="week-day">
                    <span>{c('Thu')}</span>
                    <b>14</b>
                  </div>
                  <div className="week-info">
                    <strong>{c('Winter concert (moved)')}</strong>
                    <span>{c('Maya · 6:00 PM · from email')}</span>
                  </div>
                  <span className="week-badge">{c('Reminder set')}</span>
                </div>
                <div className="week-row highlight">
                  <div className="week-day">
                    <span>{c('Sat')}</span>
                    <b>16</b>
                  </div>
                  <div className="week-info">
                    <strong>{c('Winter swim · Leo')}</strong>
                    <span>{c('Community Pool · 10:00 AM')}</span>
                  </div>
                  <span className="week-badge">{c('Form filled')}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
      <section className="groups-band" id="groups">
        <div className="wrap">
          <div className="groups-head">
            <p className="hand-note">{c('in your group chats')}</p>
            <h2 className="sec-title">
              {locale === 'en' ? (
                <>
                  From &quot;we should&quot; <br className="v10-desktop" />
                  to &quot;we&apos;re in.&quot;
                </>
              ) : (
                c('From "we should" to "we\'re in."')
              )}
            </h2>
            <p className="sec-lead">
              {c(
                "Add Hale to your family chat or the parent group. It answers in a line, remembers who's driving, and stays quiet the rest of the time.",
              )}
            </p>
          </div>
          <div
            className="chat-shuffle"
            id="chatShuffle"
            // biome-ignore lint/a11y/useSemanticElements: the mockup carousel is a labelled region, not a section landmark
            role="region"
            aria-roledescription={c('carousel')}
            aria-label={c(
              'Example group chats with Hale. Swipe left or right to see the next chat.',
            )}
          >
            <div className="cs-stage" id="csStage">
              <article className="cs-card" data-chat="0" aria-label={c('Saturday crew group chat')}>
                <span
                  className="phone-key cs-key cs-key-left"
                  aria-hidden="true"
                  style={{
                    top: 'calc(var(--cw) * 176 / 426)',
                    height: 'calc(var(--cw) * 32 / 426)',
                  }}
                />
                <span
                  className="phone-key cs-key cs-key-left"
                  aria-hidden="true"
                  style={{
                    top: 'calc(var(--cw) * 238 / 426)',
                    height: 'calc(var(--cw) * 62 / 426)',
                  }}
                />
                <span
                  className="phone-key cs-key cs-key-left"
                  aria-hidden="true"
                  style={{
                    top: 'calc(var(--cw) * 312 / 426)',
                    height: 'calc(var(--cw) * 62 / 426)',
                  }}
                />
                <span
                  className="phone-key cs-key cs-key-right"
                  aria-hidden="true"
                  style={{
                    top: 'calc(var(--cw) * 258 / 426)',
                    height: 'calc(var(--cw) * 96 / 426)',
                  }}
                />
                <div className="im-screen">
                  <div className="im-status" aria-hidden="true">
                    <span className="im-time">9:41</span>
                    <span className="im-island" />
                    <span className="im-sig">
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
                        width="17"
                        height="12"
                        viewBox="0 0 17 12"
                        fill="currentColor"
                      >
                        <path d="M8.5 2.2c2.3 0 4.4.9 6 2.4l-1.5 1.6a6.4 6.4 0 0 0-9 0L2.5 4.6a8.6 8.6 0 0 1 6-2.4Zm0 3.6c1.3 0 2.5.5 3.4 1.4L10.4 8.8a2.7 2.7 0 0 0-3.8 0L5.1 7.2a4.8 4.8 0 0 1 3.4-1.4Zm0 3.4 1.6 1.7a2.2 2.2 0 0 1-3.2 0L8.5 9.2Z" />
                      </svg>
                      <svg
                        aria-hidden="true"
                        width="25"
                        height="12"
                        viewBox="0 0 25 12"
                        fill="none"
                      >
                        <rect
                          x=".6"
                          y=".6"
                          width="21"
                          height="10.8"
                          rx="3"
                          stroke="currentColor"
                          strokeOpacity=".35"
                          strokeWidth="1.2"
                        />
                        <rect
                          x="2.2"
                          y="2.2"
                          width="17.8"
                          height="7.6"
                          rx="1.8"
                          fill="currentColor"
                        />
                        <path
                          d="M23 4.2v3.6c.8-.3 1.3-1 1.3-1.8S23.8 4.5 23 4.2Z"
                          fill="currentColor"
                          fillOpacity=".4"
                        />
                      </svg>
                    </span>
                  </div>
                  <div className="im-head">
                    <span className="im-back" aria-hidden="true">
                      <svg
                        aria-hidden="true"
                        width="12"
                        height="20"
                        viewBox="0 0 12 20"
                        fill="none"
                      >
                        <path
                          d="M10 2 2.5 10 10 18"
                          stroke="currentColor"
                          strokeWidth="2.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                      <span className="im-unread">3</span>
                    </span>
                    <div className="im-group">
                      <span className="im-avs" aria-hidden="true">
                        <span className="av av-b">{c('D')}</span>
                        <span className="av av-a">{c('M')}</span>
                        <img className="av" src="/jan1/assets/hale-logo.jpeg" alt="" />
                      </span>
                      <span className="im-gname">
                        {c('Saturday crew ')}
                        <svg
                        aria-hidden="true"
                          width="6"
                          height="10"
                          viewBox="0 0 6 10"
                          fill="none"
                        >
                          <path
                            d="m1.2 1 3.6 4-3.6 4"
                            stroke="currentColor"
                            strokeWidth="1.6"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </span>
                    </div>
                  </div>
                  <div className="im-thread">
                    <p className="im-stamp">
                      <b>{c('Today')}</b>
                      {c(' 9:41 AM')}
                    </p>
                    <div className="im-row in">
                      <span className="av av-b">{c('D')}</span>
                      <div className="im-col">
                        <span className="im-who">{c('Dana')}</span>
                        <div className="im-b tail">
                          {c('Joint party for Leo and Aria? Somewhere indoor')}
                        </div>
                      </div>
                    </div>
                    <div className="im-row in hale">
                      <img className="av" src="/jan1/assets/hale-logo.jpeg" alt="" />
                      <div className="im-col">
                        <span className="im-who">{c('Hale')}</span>
                        <div className="im-b tail">
                          {c(
                            'Two nearby take Saturday groups of 8: the climbing gym (ages 3 to 7) or the clay cafe (ages 4+).',
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="im-row in">
                      <span className="av av-b">{c('D')}</span>
                      <div className="im-col">
                        <span className="im-who">{c('Dana')}</span>
                        <div className="im-b tail">
                          {c('Climbing gym! Set for Sat the 16th at 2')}
                        </div>
                      </div>
                    </div>
                    <div className="im-row out">
                      <div className="im-col">
                        <div className="im-b tail">{c('Love that! I can bring the cake 🎂')}</div>
                        <span className="im-delivered">{c('Delivered')}</span>
                      </div>
                    </div>
                    <div className="im-row in">
                      <span className="av av-b">{c('D')}</span>
                      <div className="im-col">
                        <span className="im-who">{c('Dana')}</span>
                        <div className="im-b tail">{c('Perfect, thank you! See you then')}</div>
                      </div>
                    </div>
                  </div>
                  <div className="im-compose" aria-hidden="true">
                    <span className="im-plus">
                      <svg
                        aria-hidden="true"
                        width="16"
                        height="16"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                      >
                        <path d="M8 2v12M2 8h12" />
                      </svg>
                    </span>
                    <div className="im-field">
                      <span>{c('iMessage')}</span>
                      <svg
                        aria-hidden="true"
                        width="12"
                        height="17"
                        viewBox="0 0 12 17"
                        fill="currentColor"
                      >
                        <rect x="3.5" y=".5" width="5" height="10" rx="2.5" />
                        <path
                          d="M1.2 8a4.8 4.8 0 0 0 9.6 0"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.2"
                          strokeLinecap="round"
                        />
                        <path
                          d="M6 13v3"
                          stroke="currentColor"
                          strokeWidth="1.2"
                          strokeLinecap="round"
                        />
                      </svg>
                    </div>
                  </div>
                  <span className="im-home" aria-hidden="true" />
                </div>
              </article>
              <article
                className="cs-card"
                data-chat="1"
                aria-label={c('Swim this winter group chat')}
              >
                <span
                  className="phone-key cs-key cs-key-left"
                  aria-hidden="true"
                  style={{
                    top: 'calc(var(--cw) * 176 / 426)',
                    height: 'calc(var(--cw) * 32 / 426)',
                  }}
                />
                <span
                  className="phone-key cs-key cs-key-left"
                  aria-hidden="true"
                  style={{
                    top: 'calc(var(--cw) * 238 / 426)',
                    height: 'calc(var(--cw) * 62 / 426)',
                  }}
                />
                <span
                  className="phone-key cs-key cs-key-left"
                  aria-hidden="true"
                  style={{
                    top: 'calc(var(--cw) * 312 / 426)',
                    height: 'calc(var(--cw) * 62 / 426)',
                  }}
                />
                <span
                  className="phone-key cs-key cs-key-right"
                  aria-hidden="true"
                  style={{
                    top: 'calc(var(--cw) * 258 / 426)',
                    height: 'calc(var(--cw) * 96 / 426)',
                  }}
                />
                <div className="im-screen">
                  <div className="im-status" aria-hidden="true">
                    <span className="im-time">9:41</span>
                    <span className="im-island" />
                    <span className="im-sig">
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
                        width="17"
                        height="12"
                        viewBox="0 0 17 12"
                        fill="currentColor"
                      >
                        <path d="M8.5 2.2c2.3 0 4.4.9 6 2.4l-1.5 1.6a6.4 6.4 0 0 0-9 0L2.5 4.6a8.6 8.6 0 0 1 6-2.4Zm0 3.6c1.3 0 2.5.5 3.4 1.4L10.4 8.8a2.7 2.7 0 0 0-3.8 0L5.1 7.2a4.8 4.8 0 0 1 3.4-1.4Zm0 3.4 1.6 1.7a2.2 2.2 0 0 1-3.2 0L8.5 9.2Z" />
                      </svg>
                      <svg
                        aria-hidden="true"
                        width="25"
                        height="12"
                        viewBox="0 0 25 12"
                        fill="none"
                      >
                        <rect
                          x=".6"
                          y=".6"
                          width="21"
                          height="10.8"
                          rx="3"
                          stroke="currentColor"
                          strokeOpacity=".35"
                          strokeWidth="1.2"
                        />
                        <rect
                          x="2.2"
                          y="2.2"
                          width="17.8"
                          height="7.6"
                          rx="1.8"
                          fill="currentColor"
                        />
                        <path
                          d="M23 4.2v3.6c.8-.3 1.3-1 1.3-1.8S23.8 4.5 23 4.2Z"
                          fill="currentColor"
                          fillOpacity=".4"
                        />
                      </svg>
                    </span>
                  </div>
                  <div className="im-head">
                    <span className="im-back" aria-hidden="true">
                      <svg
                        aria-hidden="true"
                        width="12"
                        height="20"
                        viewBox="0 0 12 20"
                        fill="none"
                      >
                        <path
                          d="M10 2 2.5 10 10 18"
                          stroke="currentColor"
                          strokeWidth="2.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                      <span className="im-unread">2</span>
                    </span>
                    <div className="im-group">
                      <span className="im-avs" aria-hidden="true">
                        <span className="av av-c">{c('A')}</span>
                        <span className="av av-d">{c('J')}</span>
                        <img className="av" src="/jan1/assets/hale-logo.jpeg" alt="" />
                      </span>
                      <span className="im-gname">
                        {c('Swim this winter? ')}
                        <svg
                        aria-hidden="true"
                          width="6"
                          height="10"
                          viewBox="0 0 6 10"
                          fill="none"
                        >
                          <path
                            d="m1.2 1 3.6 4-3.6 4"
                            stroke="currentColor"
                            strokeWidth="1.6"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </span>
                    </div>
                  </div>
                  <div className="im-thread">
                    <p className="im-stamp">
                      <b>{c('Today')}</b>
                      {c(' 9:41 AM')}
                    </p>
                    <div className="im-row in">
                      <span className="av av-c">{c('A')}</span>
                      <div className="im-col">
                        <span className="im-who">{c('Aisha')}</span>
                        <div className="im-b tail">
                          {c('Same swim class for all three kids this winter?')}
                        </div>
                      </div>
                    </div>
                    <div className="im-row in hale">
                      <img className="av" src="/jan1/assets/hale-logo.jpeg" alt="" />
                      <div className="im-col">
                        <span className="im-who">{c('Hale')}</span>
                        <div className="im-b tail">
                          {c(
                            'The 9:30 Saturday class at the community pool has room for all three. With your ok, I can fill the forms.',
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="im-row out">
                      <div className="im-col">
                        <div className="im-b tail">{c("We're in 🙌")}</div>
                      </div>
                    </div>
                    <div className="im-row in hale">
                      <img className="av" src="/jan1/assets/hale-logo.jpeg" alt="" />
                      <div className="im-col">
                        <span className="im-who">{c('Hale')}</span>
                        <div className="im-b tail">
                          {c("On it! I'll let you know when the forms are ready.")}
                        </div>
                      </div>
                    </div>
                    <div className="im-row out">
                      <div className="im-col">
                        <div className="im-b tail">{c('Thank you!')}</div>
                        <span className="im-delivered">{c('Delivered')}</span>
                      </div>
                    </div>
                  </div>
                  <div className="im-compose" aria-hidden="true">
                    <span className="im-plus">
                      <svg
                        aria-hidden="true"
                        width="16"
                        height="16"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                      >
                        <path d="M8 2v12M2 8h12" />
                      </svg>
                    </span>
                    <div className="im-field">
                      <span>{c('iMessage')}</span>
                      <svg
                        aria-hidden="true"
                        width="12"
                        height="17"
                        viewBox="0 0 12 17"
                        fill="currentColor"
                      >
                        <rect x="3.5" y=".5" width="5" height="10" rx="2.5" />
                        <path
                          d="M1.2 8a4.8 4.8 0 0 0 9.6 0"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.2"
                          strokeLinecap="round"
                        />
                        <path
                          d="M6 13v3"
                          stroke="currentColor"
                          strokeWidth="1.2"
                          strokeLinecap="round"
                        />
                      </svg>
                    </div>
                  </div>
                  <span className="im-home" aria-hidden="true" />
                </div>
              </article>
              <article
                className="cs-card"
                data-chat="2"
                aria-label={c('Spring break camp group chat')}
              >
                <span
                  className="phone-key cs-key cs-key-left"
                  aria-hidden="true"
                  style={{
                    top: 'calc(var(--cw) * 176 / 426)',
                    height: 'calc(var(--cw) * 32 / 426)',
                  }}
                />
                <span
                  className="phone-key cs-key cs-key-left"
                  aria-hidden="true"
                  style={{
                    top: 'calc(var(--cw) * 238 / 426)',
                    height: 'calc(var(--cw) * 62 / 426)',
                  }}
                />
                <span
                  className="phone-key cs-key cs-key-left"
                  aria-hidden="true"
                  style={{
                    top: 'calc(var(--cw) * 312 / 426)',
                    height: 'calc(var(--cw) * 62 / 426)',
                  }}
                />
                <span
                  className="phone-key cs-key cs-key-right"
                  aria-hidden="true"
                  style={{
                    top: 'calc(var(--cw) * 258 / 426)',
                    height: 'calc(var(--cw) * 96 / 426)',
                  }}
                />
                <div className="im-screen">
                  <div className="im-status" aria-hidden="true">
                    <span className="im-time">9:41</span>
                    <span className="im-island" />
                    <span className="im-sig">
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
                        width="17"
                        height="12"
                        viewBox="0 0 17 12"
                        fill="currentColor"
                      >
                        <path d="M8.5 2.2c2.3 0 4.4.9 6 2.4l-1.5 1.6a6.4 6.4 0 0 0-9 0L2.5 4.6a8.6 8.6 0 0 1 6-2.4Zm0 3.6c1.3 0 2.5.5 3.4 1.4L10.4 8.8a2.7 2.7 0 0 0-3.8 0L5.1 7.2a4.8 4.8 0 0 1 3.4-1.4Zm0 3.4 1.6 1.7a2.2 2.2 0 0 1-3.2 0L8.5 9.2Z" />
                      </svg>
                      <svg
                        aria-hidden="true"
                        width="25"
                        height="12"
                        viewBox="0 0 25 12"
                        fill="none"
                      >
                        <rect
                          x=".6"
                          y=".6"
                          width="21"
                          height="10.8"
                          rx="3"
                          stroke="currentColor"
                          strokeOpacity=".35"
                          strokeWidth="1.2"
                        />
                        <rect
                          x="2.2"
                          y="2.2"
                          width="17.8"
                          height="7.6"
                          rx="1.8"
                          fill="currentColor"
                        />
                        <path
                          d="M23 4.2v3.6c.8-.3 1.3-1 1.3-1.8S23.8 4.5 23 4.2Z"
                          fill="currentColor"
                          fillOpacity=".4"
                        />
                      </svg>
                    </span>
                  </div>
                  <div className="im-head">
                    <span className="im-back" aria-hidden="true">
                      <svg
                        aria-hidden="true"
                        width="12"
                        height="20"
                        viewBox="0 0 12 20"
                        fill="none"
                      >
                        <path
                          d="M10 2 2.5 10 10 18"
                          stroke="currentColor"
                          strokeWidth="2.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </span>
                    <div className="im-group">
                      <span className="im-avs" aria-hidden="true">
                        <span className="av av-e">{c('N')}</span>
                        <span className="av av-a">{c('S')}</span>
                        <img className="av" src="/jan1/assets/hale-logo.jpeg" alt="" />
                      </span>
                      <span className="im-gname">
                        {c('Spring break camp ')}
                        <svg
                        aria-hidden="true"
                          width="6"
                          height="10"
                          viewBox="0 0 6 10"
                          fill="none"
                        >
                          <path
                            d="m1.2 1 3.6 4-3.6 4"
                            stroke="currentColor"
                            strokeWidth="1.6"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </span>
                    </div>
                  </div>
                  <div className="im-thread">
                    <p className="im-stamp">
                      <b>{c('Today')}</b>
                      {c(' 9:41 AM')}
                    </p>
                    <div className="im-row out">
                      <div className="im-col">
                        <div className="im-b tail">
                          {c('Any good spring break camps for Maya?')}
                        </div>
                      </div>
                    </div>
                    <div className="im-row in">
                      <span className="av av-e">{c('N')}</span>
                      <div className="im-col">
                        <span className="im-who">{c('Nina')}</span>
                        <div className="im-b tail">
                          {c('We need one too. Full days if possible')}
                        </div>
                      </div>
                    </div>
                    <div className="im-row in hale">
                      <img className="av" src="/jan1/assets/hale-logo.jpeg" alt="" />
                      <div className="im-col">
                        <span className="im-who">{c('Hale')}</span>
                        <div className="im-b tail">
                          {c(
                            'The science museum camp runs full days, 9 to 4, for ages 6 to 9. Want me to check spots for both kids?',
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="im-row out">
                      <div className="im-col">
                        <div className="im-b tail">{c('Yes please!')}</div>
                        <span className="im-delivered">{c('Delivered')}</span>
                      </div>
                    </div>
                    <div className="im-row in">
                      <span className="av av-e">{c('N')}</span>
                      <div className="im-col">
                        <span className="im-who">{c('Nina')}</span>
                        <div className="im-b tail">
                          {c("Thanks for asking! Hope there's room for both 🤞")}
                        </div>
                      </div>
                    </div>
                  </div>
                  <div className="im-compose" aria-hidden="true">
                    <span className="im-plus">
                      <svg
                        aria-hidden="true"
                        width="16"
                        height="16"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                      >
                        <path d="M8 2v12M2 8h12" />
                      </svg>
                    </span>
                    <div className="im-field">
                      <span>{c('iMessage')}</span>
                      <svg
                        aria-hidden="true"
                        width="12"
                        height="17"
                        viewBox="0 0 12 17"
                        fill="currentColor"
                      >
                        <rect x="3.5" y=".5" width="5" height="10" rx="2.5" />
                        <path
                          d="M1.2 8a4.8 4.8 0 0 0 9.6 0"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.2"
                          strokeLinecap="round"
                        />
                        <path
                          d="M6 13v3"
                          stroke="currentColor"
                          strokeWidth="1.2"
                          strokeLinecap="round"
                        />
                      </svg>
                    </div>
                  </div>
                  <span className="im-home" aria-hidden="true" />
                </div>
              </article>
            </div>
            <div className="cs-controls">
              <button className="cs-btn cs-prev" type="button" aria-label={c('Previous chat')}>
                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none">
                  <path
                    d="M11 3.5 5.5 9l5.5 5.5"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
              <div className="cs-dots" role="tablist" aria-label={c('Choose a chat')}>
                <button
                  className="cs-dot"
                  type="button"
                  role="tab"
                  aria-label={c('Saturday crew')}
                  aria-selected="true"
                />
                <button
                  className="cs-dot"
                  type="button"
                  role="tab"
                  aria-label={c('Swim this winter?')}
                  aria-selected="false"
                />
                <button
                  className="cs-dot"
                  type="button"
                  role="tab"
                  aria-label={c('Spring break camp')}
                  aria-selected="false"
                />
              </div>
              <button className="cs-btn cs-next" type="button" aria-label={c('Next chat')}>
                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none">
                  <path
                    d="m7 3.5 5.5 5.5L7 14.5"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>
            <p className="cs-hint hand-note" aria-hidden="true">
              {c('swipe to flip through')}
            </p>
            <p className="cs-live" aria-live="polite" />
          </div>
        </div>
      </section>
      <section className="pricing-band" id="pricing">
        <div className="wrap">
          <div className="pricing-head">
            <p className="hand-note">{c('yearly or monthly')}</p>
            <h2 className="sec-title">{c('A plan for your whole family year.')}</h2>
            <p className="sec-lead">
              {c("Choose yearly or monthly billing. Full refund anytime if it's not for you.")}
            </p>
          </div>
          <Jan1PlanGrid
            locale={locale}
            currency={currency}
            smsNumber={smsNumber}
            prefill={prefill}
            source={source}
            placement="home"
            featuredClass="plan-grid"
          />
          <p className="pricing-note">
            {c(
              'Prices shown in {currency}, billed yearly or monthly. Changed your mind? Email ',
            ).replace('{currency}', currency)}
            <a href="mailto:aloha@villagehale.com">{c('aloha@villagehale.com')}</a>
            {c(' for a full refund anytime.')}
          </p>
          <div className="faq-wrap" id="faq">
            <div className="faq-intro">
              <p className="hand-note">{c('good questions')}</p>
              <h2 className="sec-title">{c('What parents ask first.')}</h2>
              <a className="text-link" href={h('/faq')}>
                {c('See all questions →')}
              </a>
            </div>
            <div className="faq-list">
              <details className="faq-item" open>
                <summary>{c('Can I get a refund?')}</summary>
                <p>
                  {c(
                    'Yes, anytime. Email aloha@villagehale.com and we will refund you and end the membership.',
                  )}
                </p>
              </details>
              <details className="faq-item">
                <summary>{c('Do I need to download an app?')}</summary>
                <p>
                  {c(
                    'No. Hale works in the text messages you already use, 1-on-1 or in your family group chat.',
                  )}
                </p>
              </details>
              <details className="faq-item">
                <summary>{c('Does Hale ever pay without asking?')}</summary>
                <p>
                  {c(
                    "No. Hale only fills in a registration after you say yes, and paying is always a parent's tap.",
                  )}
                </p>
              </details>
            </div>
          </div>
        </div>
      </section>
      <section className="closing-band" aria-label={c('Start texting Hale')}>
        <div className="wrap closing-grid">
          <div className="stamp-collage" aria-hidden="true">
            <figure className="stamp s1">
              <img src="/jan1/assets/photos/soccer.jpg" alt="" />
              <span>{c('soccer saturdays')}</span>
            </figure>
            <figure className="stamp s2">
              <img src="/jan1/assets/photos/stamp-dance.jpg" alt="" />
              <span>{c('dance class')}</span>
            </figure>
            <figure className="stamp s3">
              <img src="/jan1/assets/photos/stamp-camp.jpg" alt="" />
              <span>{c('camp games')}</span>
            </figure>
            <figure className="stamp s4">
              <img src="/jan1/assets/photos/stamp-library.jpg" alt="" />
              <span>{c('storytime')}</span>
            </figure>
            <figure className="stamp s5">
              <img src="/jan1/assets/photos/craft.jpg" alt="" />
              <span>{c('art afternoon')}</span>
            </figure>
          </div>
          <div className="closing-copy">
            <p className="closing-hand hand-note">
              {c('for every parent holding the whole year in their head')}
            </p>
            <h2>
              {c('Ready to hand off')}
              <br />
              {c(' the sign-ups?')}
            </h2>
            <p>
              {c(
                'Start one text thread with Hale. Tell Hale what your kids are into, and Hale finds what fits.',
              )}
            </p>
            <TextCta
              className="btn btn-navy btn-lg"
              placement="home"
              locale={locale}
              smsNumber={smsNumber}
              prefill={prefill}
              source={source}
            >
              {c('Text Hale')}
            </TextCta>
            <span className="closing-fine">
              {c('Family {annual} or {monthly} {currency} · Full refund anytime')
                .replace('{annual}', familyPrice(currency).annualLabel)
                .replace('{monthly}', familyPrice(currency).monthlyLabel)
                .replace('{currency}', currency)}
            </span>
          </div>
        </div>
      </section>
    </main>
  );
}
