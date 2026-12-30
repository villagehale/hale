import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { jan1Copy } from '../copy';
import { TextCta } from '../text-cta';

export function Jan1ActivitiesMain({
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
  const _h = (path: string) => localeHref(locale, path);
  return (
    <main id="main" className="sub-main sub-main-v4">
      <section className="sub-hero sub-hero-v4 band-yellow">
        <div className="wrap sub-hero-grid">
          <div className="sub-hero-copy">
            <p className="hand-note">{c('activities')}</p>
            <h1>{c('Things to do with your kids, near you.')}</h1>
            <p className="sub-lead">
              {c(
                'Story times, drop-in play, swim, camps and rec programs. Tell Hale where you are and how old the kids are, and it finds what’s on.',
              )}
            </p>
          </div>
          <div className="sub-art sub-art-pair" aria-hidden="true">
            <figure className="sa-photo sa-back">
              <img src="/jan1/assets/photos/dance.jpg" alt="" />
              <figcaption>{c('dance class')}</figcaption>
            </figure>
            <figure className="sa-photo sa-main">
              <img src="/jan1/assets/photos/stamp-music.jpg" alt="" />
            </figure>
            <div className="sa-note sa-note-small">{c('What’s on this weekend?')}</div>
          </div>
        </div>
      </section>
      <section className="sub-section">
        <div className="wrap">
          <div className="center-head">
            <p className="hand-note">{c('what hale looks for')}</p>
            <h2 className="sec-title">{c('Six kinds of things worth doing.')}</h2>
            <p className="sec-lead">
              {c(
                'Hale looks them up live for your kids’ ages and where you are, then sends a short list with the source for each.',
              )}
            </p>
          </div>
          <div className="act-grid">
            <article className="act-card">
              <img src="/jan1/assets/photos/swim.jpg" alt="" />
              <h3>{c('Swim lessons')}</h3>
              <p>{c('Parent and tot, learn-to-swim levels, and when the next session opens.')}</p>
            </article>
            <article className="act-card tilt-r">
              <img src="/jan1/assets/photos/stamp-camp.jpg" alt="" />
              <h3>{c('Camps')}</h3>
              <p>{c('Summer, March break and days off school, with the date sign-ups open.')}</p>
            </article>
            <article className="act-card">
              <img src="/jan1/assets/photos/library.jpg" alt="" />
              <h3>{c('Story times and drop-ins')}</h3>
              <p>{c('Libraries, family centres and play mornings you can just show up to.')}</p>
            </article>
            <article className="act-card tilt-r">
              <img src="/jan1/assets/photos/stamp-dance.jpg" alt="" />
              <h3>{c('Rec programs')}</h3>
              <p>{c('Classes at community centres, from toddler gym to art and dance.')}</p>
            </article>
            <article className="act-card">
              <img src="/jan1/assets/photos/soccer.jpg" alt="" />
              <h3>{c('Sports')}</h3>
              <p>{c('Soccer, skating, gymnastics and the rest, by age and day of the week.')}</p>
            </article>
            <article className="act-card tilt-r">
              <img src="/jan1/assets/photos/skate.jpg" alt="" />
              <h3>{c('This weekend')}</h3>
              <p>{c('Outings, parks and one‑time events, when you need an idea for Saturday.')}</p>
            </article>
          </div>
        </div>
      </section>
      <section className="sub-section">
        <div className="wrap two-col act-example">
          <div>
            <p className="hand-note">{c('try it')}</p>
            <h2 className="sec-title">
              {locale === 'en' ? (
                <>
                  Ask the way <br className="v10-desktop" />
                  you’d ask a friend.
                </>
              ) : (
                c('Ask the way you’d ask a friend.')
              )}
            </h2>
            <p className="body-p">
              {c(
                'Say how old the kids are and when you can go. Hale answers with a few good options, not thirty.',
              )}
            </p>
            <p className="sub-fine">{c('Example chat. Places and times are made up.')}</p>
          </div>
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
                        <rect x="21.5" y="4" width="1.8" height="4" rx="0.9" fill="currentColor" />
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
                          {c('Three nearby:')}
                          <br />
                          {c('1. Parent & tot swim (ages 2–4), 9:15 a.m.')}
                          <br />
                          {c('2. Library story time (ages 2–5), 10:30 a.m.')}
                          <br />
                          {c('3. Drop-in play at the community centre, 10 to noon')}
                          <br />
                          {c('Want the links?')}
                        </div>
                      </div>
                      <div className="ios-msg me">
                        <div className="ios-bubble">{c('Story time! Link please')}</div>
                        <span className="ios-delivered">{c('Delivered')}</span>
                      </div>
                      <div className="ios-msg hale">
                        <img className="ios-sender" src="/jan1/assets/hale-logo.jpeg" alt="" />
                        <div className="ios-bubble">
                          {c('Here’s the library page. No sign-up needed for this one.')}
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
      </section>
      <section className="sub-cta">
        <div className="wrap">
          <p className="hand-note">{c('say hi to hale')}</p>
          <h2>
            <span className="mobile-only">{c('What’s on this weekend?')}</span>
            <span className="desktop-only">{c('Find something near you.')}</span>
          </h2>
          <p>{c('Text Hale the kids’ ages and where you are. It sends a few good options.')}</p>
          <TextCta
            className="btn btn-navy btn-lg"
            placement="activities"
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
