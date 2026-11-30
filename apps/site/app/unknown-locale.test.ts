import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * VIL-823. `assertLocale` guards a page only where it is called, and a page and its metadata
 * render beside the layout, so the layout's own 404 stops neither. Each one is run here with
 * a path segment that is no language.
 */
const ROOT = join(process.cwd(), 'app/[locale]');
const FILES = (readdirSync(ROOT, { recursive: true }) as string[])
  .filter((file) => /(^|\/)(page|layout)\.tsx$/.test(file))
  .sort();
const NOT_FOUND = { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' };

describe('a path whose first part is no language', () => {
  it('names every page and the layout', () => {
    expect(FILES.length).toBeGreaterThanOrEqual(18);
    expect(FILES).toEqual(expect.arrayContaining(['layout.tsx', 'page.tsx', 'pricing/page.tsx']));
  });

  it.each(FILES.flatMap((file) => ['meta.json', 'api', 'es'].map((locale) => [file, locale])))(
    '%s answers 404 to %s, in its metadata and in its render',
    async (file, locale) => {
      const module = (await import(join(ROOT, file as string))) as Record<
        'default' | 'generateMetadata',
        ((props: object) => unknown) | undefined
      >;
      const asked = [module.default, module.generateMetadata].filter((part) => part !== undefined);
      expect(asked.length).toBeGreaterThan(0);
      for (const part of asked) {
        const props = {
          params: Promise.resolve({ locale, slug: 'x', city: 'toronto', age: '6', rest: ['x'] }),
          searchParams: Promise.resolve({}),
          children: null,
        };
        await expect((async () => part(props))()).rejects.toMatchObject(NOT_FOUND);
      }
    },
  );
});
