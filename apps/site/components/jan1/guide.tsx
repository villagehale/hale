import { SiteFooter } from '~/components/site-footer';
import { SiteHeader } from '~/components/site-header';
import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { getTranslator, isoToDate } from '~/i18n/server';
import { FRAMEWORK_SOURCES } from '~/lib/answers/frameworks';
import { guideStageFilter, headingSlug } from '~/lib/answers/guide-stage';
import { getAnswer } from '~/lib/answers/index';
import type { AnswerPage } from '~/lib/answers/types';
import { jan1Copy } from './copy';
import { TextCta } from './text-cta';

/** One template for every parenting guide. The article body is the existing answer content. */
export function Jan1Guide({
  locale,
  page,
  smsNumber,
  prefill,
  source = null,
}: {
  locale: Locale;
  page: AnswerPage;
  smsNumber: string;
  prefill: string;
  source?: string | null;
}) {
  const c = (english: string) => jan1Copy(locale, english);
  const article = getTranslator(locale, 'AnswerArticle');
  const stage = guideStageFilter(page.stage);
  const related = page.related
    .map(getAnswer)
    .filter((item): item is AnswerPage => Boolean(item?.published));
  const toc = [
    { id: 'short-answer', title: article('shortAnswer') },
    { id: 'key-takeaways', title: article('keyTakeaways') },
    ...page.sections.map((section) => ({
      id: headingSlug(section.heading),
      title: section.heading,
    })),
    ...(page.faqs.length > 0 ? [{ id: 'parents-also-ask', title: article('parentsAlsoAsk') }] : []),
    { id: 'sources', title: article('sources') },
  ];

  return (
    <div className="subpage">
      <SiteHeader locale={locale} source={source} />
      <main id="main" className="sub-main sub-main-v4">
        <section className="sub-hero sub-hero-v4 band-cream guide-hero">
          <div className="wrap sub-hero-grid">
            <div className="sub-hero-copy">
              <p className="hand-note">
                <a href={localeHref(locale, '/answers')}>{c('parenting guides')}</a>
              </p>
              <h1>{c(page.question)}</h1>
              {stage ? (
                <p className="sub-lead">
                  <span className="guide-meta">
                    <b>{c(stage.label)}</b> {c(stage.range)}
                  </span>
                </p>
              ) : null}
            </div>
            <div className="sub-art" aria-hidden="true">
              <figure className="sa-photo sa-main">
                <img src="/jan1/assets/photos/craft.jpg" alt="" />
              </figure>
            </div>
          </div>
        </section>
        <section className="sub-section">
          <div className="wrap guide-layout">
            <nav className="faq-jump" aria-label={c('On this page')}>
              <span className="hand-note">{c('on this page')}</span>
              {toc.map((item) => (
                <a key={item.id} href={`#${item.id}`}>
                  {item.title}
                </a>
              ))}
            </nav>
            <article className="doc guide-doc">
              <section id="short-answer">
                <h2>{article('shortAnswer')}</h2>
                <p>{page.answer}</p>
                <p>{article('guidanceNote', { date: isoToDate(page.updated) })}</p>
              </section>
              <section>
                <h2 id="key-takeaways">{article('keyTakeaways')}</h2>
                <ol>
                  {page.keyTakeaways.map((takeaway, index) => (
                    <li key={takeaway}>
                      <span>{String(index + 1).padStart(2, '0')}</span>
                      <span>{takeaway}</span>
                    </li>
                  ))}
                </ol>
              </section>
              {page.sections.map((section) => (
                <section key={section.heading} id={headingSlug(section.heading)}>
                  <h2>{section.heading}</h2>
                  {section.body.map((paragraph) => (
                    <p key={paragraph}>{paragraph}</p>
                  ))}
                </section>
              ))}
              {page.faqs.length > 0 ? (
                <section id="parents-also-ask">
                  <h2>{article('parentsAlsoAsk')}</h2>
                  <div>
                    {page.faqs.map((faq) => (
                      <details key={faq.question} id={headingSlug(faq.question)}>
                        <summary>
                          <h3>{faq.question}</h3>
                          <span />
                        </summary>
                        <div>
                          <p>{faq.answer}</p>
                        </div>
                      </details>
                    ))}
                  </div>
                </section>
              ) : null}
              <section id="sources">
                <h2>{article('sources')}</h2>
                <p>{article('sourcesLede')}</p>
                <ul>
                  {page.citations.map((citation) => {
                    const framework = FRAMEWORK_SOURCES[citation.framework];
                    if (!framework) return null;
                    return (
                      <li key={citation.reference}>
                        {framework.home ? (
                          <a href={framework.home} target="_blank" rel="noreferrer">
                            <span>{framework.label}</span>
                          </a>
                        ) : (
                          <span>{framework.label}</span>
                        )}
                        <p>{citation.reference}</p>
                        {citation.excerpt ? (
                          <p>
                            <span>{article('inSummary').trim()}</span> {citation.excerpt}
                          </p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </section>
              <aside>
                <span />
                <div>
                  <p id="please-read">{article('disclaimerEyebrow')}</p>
                  <p>{article('disclaimerHeading')}</p>
                  <p>{article('disclaimerBody')}</p>
                </div>
              </aside>
            </article>
          </div>
        </section>
        {related.length > 0 ? (
          <section className="sub-section">
            <div className="wrap">
              <div className="center-head">
                <p className="hand-note">{article('relatedGuides')}</p>
              </div>
              <div className="guide-grid">
                {related.map((item, index) => {
                  const itemStage = guideStageFilter(item.stage);
                  return (
                    <a
                      key={item.slug}
                      className={index % 2 === 1 ? 'guide-card tilt-r' : 'guide-card'}
                      href={localeHref(locale, `/answers/${item.slug}`)}
                    >
                      <span className="guide-meta">
                        <b>{itemStage ? c(itemStage.label) : item.stage}</b>
                        {itemStage ? ` ${c(itemStage.range)}` : ''}
                      </span>
                      <h3>{c(item.question)}</h3>
                      <p>{c(item.description)}</p>
                      <span className="guide-read">{c('Read the guide →')}</span>
                    </a>
                  );
                })}
              </div>
            </div>
          </section>
        ) : null}
        <section className="sub-cta">
          <div className="wrap">
            <p className="hand-note">{c('say hi to hale')}</p>
            <h2>{c('A question about your own child?')}</h2>
            <p>{c('Text Hale. It answers with your child’s age in mind, in a line or two.')}</p>
            <TextCta
              className="btn btn-navy btn-lg"
              placement="answer_detail"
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
      <SiteFooter locale={locale} />
    </div>
  );
}
