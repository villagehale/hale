import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { jan1Copy } from '../copy';
import { TextCta } from '../text-cta';

export function Jan1AboutMain({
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
  return (
    <main id="main" className="sub-main sub-main-v4">
      <section className="sub-hero sub-hero-v4 band-cream band-shore">
        <div className="wrap sub-hero-grid">
          <div className="sub-hero-copy">
            <p className="hand-note">{c('about hale')}</p>
            <h1>{c('An AI family agent that signs your kids up. You say yes.')}</h1>
            <p className="sub-lead">{c('Two parents building the agent we wanted.')}</p>
          </div>
          <div className="sub-art sub-art-pair" aria-hidden="true">
            <figure className="sa-photo sa-back">
              <img src="/jan1/assets/photos/camp.jpg" alt="" />
              <figcaption>{c('summer camps')}</figcaption>
            </figure>
            <figure className="sa-photo sa-main">
              <img src="/jan1/assets/photos/art.jpg" alt="" />
              <figcaption>{c('art afternoon')}</figcaption>
            </figure>
            <div className="sa-note sa-note-small desktop-hide">{c('You just say yes.')}</div>
          </div>
        </div>
      </section>
      <section className="sub-section">
        <div className="wrap about-intro">
          <div className="two-notes">
            <div className="paper-note">
              <p className="hand-note">{c('our mission')}</p>
              <p>
                {c(
                  'Every parent should have someone who knows the family. Across every stage of childhood, from the first months to almost grown.',
                )}
              </p>
            </div>
            <div className="paper-note tilt-r">
              <p className="hand-note">{c('what hale does')}</p>
              <p>
                {c(
                  'Hale is an AI family agent. Hale finds swim, skating, art and camp spots that fit. You say yes, Hale fills in the registration and puts it on your calendar. You just tap to pay.',
                )}
              </p>
              <p className="note-small">{c('No app to download.')}</p>
              <ul className="plan-list">
                <li>{c('Knows your family.')}</li>
                <li>{c('Finds what fits, each find with the page it came from.')}</li>
                <li>{c('Signs them up with your ok.')}</li>
                <li>{c('Runs the group chat: who’s in, and who is driving.')}</li>
                <li>{c('Reads your Gmail and calendar')}</li>
              </ul>
            </div>
          </div>
        </div>
      </section>
      <section className="sub-section">
        <div className="wrap two-col">
          <div>
            <p className="hand-note">{c('what makes hale different')}</p>
            <ul className="check-list">
              <li>{c('It lives in your texts. No app, no new account to learn.')}</li>
              <li>
                {c(
                  'It searches live and shows its source. Every activity and sign-up date it finds comes with its source page, and if they disagree, the source page wins.',
                )}
              </li>
              <li>{c('Signs them up with your ok. You say yes, and you pay.')}</li>
              <li>{c('From the first months to almost grown, not one season or one app.')}</li>
            </ul>
          </div>
          <div>
            <p className="hand-note">{c('who uses hale')}</p>
            <p className="body-p">
              {c(
                'Hale is for parents and caregivers in the US and Canada with kids from newborn to 18: the parent who keeps the family calendar, co-parents who share the load, and groups of parents planning together.',
              )}
            </p>
            <p className="hand-note">{c('how hale works')}</p>
            <ol className="num-list">
              <li>{c('Text Hale. It asks where you are and how old your kids are.')}</li>
              <li>{c('It shows you what’s on this week, picked for your kids.')}</li>
              <li>{c('Hale answers in the thread you started.')}</li>
            </ol>
            <p className="body-p">
              {c('The paid plan is Family. Full refund anytime if it’s not for you. ')}
              <a href={h('/pricing')}>{c('See pricing →')}</a>
            </p>
          </div>
        </div>
      </section>
      <section className="sub-section">
        <div className="wrap team-layout">
          <div className="center-head">
            <p className="hand-note">{c('the team behind hale')}</p>
            <h2 className="sec-title">{c('Parent-built, for families.')}</h2>
            <p className="sec-lead">
              {c(
                'Hale is made by Village Hale Technologies Inc. in Georgetown, Ontario. A real person reads every note.',
              )}
            </p>
          </div>
          <div className="team-row">
            <div className="team-card">
              <span className="team-av">{c('BD')}</span>
              <strong>{c('Barton Dong')}</strong>
              <span>{c('CEO')}</span>
            </div>
            <div className="team-card tilt-r">
              <span className="team-av alt">{c('ES')}</span>
              <strong>{c('Eugene Song')}</strong>
              <span>{c('CTO')}</span>
            </div>
          </div>
          <div className="paper-note why-hale">
            <p className="hand-note">{c('why “hale”')}</p>
            <p>
              <b>{c('Hale')}</b>
              {c(' /HAH-leh/ is Hawaiian for home. The mark is a honu, a sea turtle.')}
            </p>
          </div>
        </div>
      </section>
      <section className="sub-cta">
        <div className="wrap">
          <p className="hand-note">{c('say hi to hale')}</p>
          <h2>
            <span className="mobile-only">{c('Text Hale')}</span>
            <span className="desktop-only">{c('Ready to hand off the sign-ups?')}</span>
          </h2>
          <p>
            {c(
              'Hale is an AI family agent. Hale finds swim, skating, art and camp spots that fit.',
            )}
          </p>
          <TextCta
            className="btn btn-navy btn-lg"
            placement="about"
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
