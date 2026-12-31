import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { guideStageFilter } from '~/lib/answers/guide-stage';
import { publishedAnswers } from '~/lib/answers/index';
import { jan1Copy } from '../copy';
import { TextCta } from '../text-cta';

export function Jan1AnswersMain({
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
      <section className="sub-hero sub-hero-v4 band-cream">
        <div className="wrap sub-hero-grid">
          <div className="sub-hero-copy">
            <p className="hand-note">{c('parenting guides')}</p>
            <h1>{c('Calm, cited guidance for every stage.')}</h1>
            <p className="sub-lead">
              {c(
                'Practical guides to the questions parents search, grounded in trusted parenting-health frameworks and honest about their limits.',
              )}
            </p>
          </div>
          <div className="sub-art " aria-hidden="true">
            <figure className="sa-photo sa-main">
              <img src="/jan1/assets/photos/stamp-library.jpg" alt="" />
              <figcaption>{c('storytime')}</figcaption>
            </figure>
            <div className="sa-note sa-guide">
              <b>{c('Toddler 1–3 years')}</b>
              <span>
                {c(
                  'Tantrums are a normal part of toddler development, not misbehaviour to punish away.',
                )}
              </span>
            </div>
          </div>
        </div>
      </section>
      <section className="sub-section">
        <div className="wrap">
          <div className="center-head">
            <p className="hand-note">{c('guides')}</p>
            <h2 className="sec-title">{c('15 questions parents search.')}</h2>
            <p className="sec-lead">
              {c('General guidance, never a replacement for your provider.')}
            </p>
          </div>
          <div className="guide-grid">
            {publishedAnswers.map((page, index) => {
              const stage = guideStageFilter(page.stage);
              return (
                <a
                  key={page.slug}
                  className={index % 2 === 1 ? 'guide-card tilt-r' : 'guide-card'}
                  href={h(`/answers/${page.slug}`)}
                >
                  <span className="guide-meta">
                    <b>{stage ? c(stage.label) : page.stage}</b>
                    {stage ? ` ${c(stage.range)}` : ''}
                  </span>
                  <h3>{c(page.question)}</h3>
                  <p>{c(page.description)}</p>
                  <span className="guide-read">{c('Read the guide →')}</span>
                </a>
              );
            })}
          </div>
        </div>
      </section>
      <section className="sub-cta">
        <div className="wrap">
          <p className="hand-note">{c('say hi to hale')}</p>
          <h2>{c('A question about your own child?')}</h2>
          <p>{c('Text Hale. It answers with your child’s age in mind, in a line or two.')}</p>
          <TextCta
            className="btn btn-navy btn-lg"
            placement="answers"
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
