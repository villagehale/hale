/**
 * @vitest-environment happy-dom
 */
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { PlanCheckoutButton } from './plan-checkout-button';

const SHEETS = [
  './portal.module.css',
  './signin.module.css',
  '../hale/connect/connect.module.css',
].map((file) => readFileSync(new URL(file, import.meta.url), 'utf8'));

/** Draws the button inside the portal's shell, with the stylesheets' own class names. */
function drawn(html: string): CSSStyleDeclaration {
  const style = document.createElement('style');
  style.textContent = SHEETS.join('\n');
  document.head.append(style);
  document.body.innerHTML = `<div class="shell">${html.replace(/_([A-Za-z][\w-]*?)_[0-9a-f]{6}/g, '$1')}</div>`;
  const button = document.querySelector('button');
  if (!button) throw new Error('no button');
  return getComputedStyle(button);
}

afterEach(() => {
  document.head.replaceChildren();
  document.body.replaceChildren();
});

describe('the plan page checkout button', () => {
  it('keeps its fill, its colour and its size inside the portal', () => {
    const style = drawn(renderToStaticMarkup(createElement(PlanCheckoutButton)));
    expect({ background: style.background, color: style.color, size: style.fontSize }).toEqual({
      background: '#17294a',
      color: '#f7f4ec',
      size: '13.6px',
    });
  });

  it('would lose all three in a class the shell outranks', () => {
    const style = drawn('<button class="btn full">Continue to checkout</button>');
    expect(style.background).toMatch(/^none\b/);
    expect(style.color).not.toBe('#f7f4ec');
  });
});
