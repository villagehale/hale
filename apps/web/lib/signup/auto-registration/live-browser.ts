import type { AddressLabel } from './address';
import {
  type DryAction,
  type DryControl,
  type DryDriver,
  type DrySnapshot,
  addressFitOf,
  assertActionAllowed,
  isFinalSubmitOrPay,
  liveDryRunRefusal,
  loopbackUrl,
} from './dry-run';
import { htmlShowsLoginWall } from './page-read';
import type { ParentAddress, RunKind } from './types';

const CONTROL_SELECTOR = 'input, select, textarea, button, a';

function asRole(value: string): DryControl['role'] {
  if (value === 'button' || value === 'link' || value === 'textbox' || value === 'select')
    return value;
  return 'other';
}

/**
 * A real browser for an operator dry run. The import happens only after the
 * live guard. Perform checks the hard stop again and does not click through it.
 */
export async function openLiveDryRun(input: {
  url: string;
  kind: RunKind;
  profile: ParentAddress;
  env: Record<string, string | undefined>;
  storageStatePath: string | null;
}): Promise<DryDriver> {
  if (input.kind === 'fake_portal') {
    if (!loopbackUrl(input.url)) throw new Error('fake_portal_host');
  } else {
    const refused = liveDryRunRefusal(input.env);
    if (refused) throw new Error(`live_${refused}`);
  }
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext(
    input.kind === 'real_site' && input.storageStatePath
      ? { storageState: input.storageStatePath }
      : {},
  );
  const page = await context.newPage();
  await page.goto(input.url, { waitUntil: 'domcontentloaded', timeout: 20_000 });

  const snapshot = async (): Promise<DrySnapshot> => {
    const html = (await page.content()).slice(0, 250_000);
    const raw = await page.evaluate((selector) => {
      const nodes = Array.from(document.querySelectorAll(selector)).slice(0, 80);
      return nodes.map((node, index) => {
        const el = node as HTMLElement;
        const field = node as HTMLInputElement;
        const select = node as HTMLSelectElement;
        const tag = el.tagName.toLowerCase();
        const inputType = 'type' in field ? String(field.type ?? '') : '';
        const role =
          tag === 'a'
            ? 'link'
            : tag === 'select'
              ? 'select'
              : tag === 'button' || inputType === 'submit'
                ? 'button'
                : tag === 'input' || tag === 'textarea'
                  ? 'textbox'
                  : 'other';
        const name = (
          el.getAttribute('aria-label') ||
          el.getAttribute('name') ||
          el.innerText ||
          ''
        )
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 80);
        const value = 'value' in field ? String(field.value ?? '').slice(0, 120) : '';
        const options =
          tag === 'select'
            ? Array.from(select.options)
                .map((option) => (option.label || option.value).trim())
                .filter((option) => option.length > 0)
                .slice(0, 40)
            : [];
        const style = window.getComputedStyle(el);
        return {
          id: String(index),
          name,
          role,
          inputType,
          required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
          empty: tag === 'select' ? select.value.trim().length === 0 : value.trim().length === 0,
          visible:
            style.display !== 'none' && style.visibility !== 'hidden' && inputType !== 'hidden',
          value,
          options,
        };
      });
    }, CONTROL_SELECTOR);
    const controls = raw.map((control) => ({ ...control, role: asRole(control.role) }));
    return {
      url: page.url(),
      html,
      controls,
      loginWall:
        htmlShowsLoginWall(html) ||
        controls.some(
          (control) =>
            control.inputType.toLowerCase() === 'password' ||
            /\b(sign in|log in|login)\b/i.test(control.name),
        ),
    };
  };

  let labels: readonly AddressLabel[] | null = null;
  return {
    snapshot,
    setAddressLabels: (next) => {
      labels = next;
    },
    perform: async (action: Exclude<DryAction, { kind: 'stop' }>) => {
      const current = await snapshot();
      if (input.kind !== 'guest_browse' && !labels) throw new Error('address_handoff');
      const known = labels ?? [];
      const gate = assertActionAllowed(
        action,
        {
          controls: current.controls,
          addressFit: addressFitOf(current.controls, input.profile, known),
          kinds: new Map(known.map((label) => [label.id, label.kind])),
        },
        input.profile,
        input.kind,
      );
      if (!gate.ok) throw new Error(gate.reason);
      const target = page.locator(CONTROL_SELECTOR).nth(Number(action.controlId));
      if (action.kind === 'click') await target.click();
      else if (action.kind === 'select') await target.selectOption({ label: action.text });
      else await target.fill(action.text);
    },
    releaseCart: async () => {
      const current = await snapshot();
      const release = current.controls.find(
        (control) =>
          control.visible &&
          control.role === 'button' &&
          /empty cart|clear cart|remove all|empty bag|delete cart/i.test(control.name) &&
          !isFinalSubmitOrPay(control),
      );
      if (!release) return 'not_offered';
      try {
        await page.locator(CONTROL_SELECTOR).nth(Number(release.id)).click();
        return 'released';
      } catch {
        return 'failed';
      }
    },
    close: async () => {
      await browser.close();
    },
  };
}
