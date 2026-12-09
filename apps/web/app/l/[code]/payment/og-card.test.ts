import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { paymentPreviewFixture } from './client';
import { PaymentOgPillIcon, paymentOgTitle, renderPaymentCard } from './og-card';

const PNG = [0x89, 0x50, 0x4e, 0x47];

async function png(state: string) {
  const view = paymentPreviewFixture(state);
  if (!view) throw new Error(state);
  const response = renderPaymentCard(view);
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { view, bytes };
}

describe('payment link cards', () => {
  it('keeps the static instances beside the card, not in the page font directory', () => {
    const root = existsSync(join(process.cwd(), 'app/l/og-fonts'))
      ? process.cwd()
      : join(process.cwd(), 'apps/web');
    expect(existsSync(join(root, 'app/l/og-fonts/figtree-700.ttf'))).toBe(true);
    expect(existsSync(join(root, 'app/l/og-fonts/fraunces-600.ttf'))).toBe(true);
    expect(existsSync(join(root, 'app/fonts/figtree-700.ttf'))).toBe(false);
    expect(existsSync(join(root, 'app/fonts/fraunces-600.ttf'))).toBe(false);
  });

  it('names the preview the way the mockup titles it, and draws a png', async () => {
    const ready = await png('ready');
    expect(paymentOgTitle(ready.view)).toBe("Pay for Sam's spot: Swim Kids 3 · $18.15");
    expect(paymentOgTitle({ ...ready.view, child: '{kid}' })).toBe('efun.toronto.ca');
    expect(Array.from(ready.bytes.slice(0, 4))).toEqual(PNG);

    const paid = await png('paid');
    expect(paymentOgTitle(paid.view)).toBe("You're in: Swim Kids 3");
    expect(Array.from(paid.bytes.slice(0, 4))).toEqual(PNG);

    const expired = await png('expired');
    expect(paymentOgTitle(expired.view)).toBe('The hold ran out');
    expect(Array.from(expired.bytes.slice(0, 4))).toEqual(PNG);

    const full = await png('full');
    expect(paymentOgTitle(full.view)).toBe('That class filled up');
    expect(Array.from(full.bytes.slice(0, 4))).toEqual(PNG);
  });

  it('puts an hourglass on the expired pill and keeps the clock on pay', () => {
    const expired = renderToStaticMarkup(createElement(PaymentOgPillIcon, { state: 'expired' }));
    expect(expired).toContain('M6 3h12');
    const paying = renderToStaticMarkup(createElement(PaymentOgPillIcon, { state: 'paying' }));
    expect(paying).toContain('M12 7v5l3 2');
    expect(paying).not.toContain('M6 3h12');
  });
});
