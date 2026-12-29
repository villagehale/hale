import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { requiredFromPage } from './memory';

const FIXTURE = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../browser-use/fixtures/run1-cart.json', import.meta.url)),
    'utf8',
  ),
) as { configurations_subset: Record<string, unknown> };

function activeNetShell(configurations: Record<string, unknown> = FIXTURE.configurations_subset) {
  return `<!doctype html><html><body>
<script>window.__reduxInitialState = { configurations: ${JSON.stringify(configurations)} };</script>
<footer>City of Toronto, 100 Queen Street West, Toronto ON. Emergency services. Medical offices.</footer>
</body></html>`;
}

describe('requiredFromPage on an ActiveNet shell', () => {
  it('does not treat config key names or the footer as form fields', () => {
    const fields = requiredFromPage(activeNetShell(), false);
    expect(fields).not.toContain('emergency_contact');
    expect(fields).not.toContain('medical_notes');
    expect(fields).not.toContain('allergy_notes');
    expect(fields).toContain('child_last_name');
    expect(fields).toContain('child_dob');
  });

  it('asks emergency and medical only when the site requires them', () => {
    const fields = requiredFromPage(
      activeNetShell({
        ...FIXTURE.configurations_subset,
        conf_customers_emergency1_req: true,
        conf_customers_medicalalert_req: true,
      }),
      false,
    );
    expect(fields).toContain('emergency_contact');
    expect(fields).toContain('medical_notes');
  });

  it('still reads a non-ActiveNet form from its own controls', () => {
    const html =
      '<form>Street address<input required> Emergency contact phone Allergy notes Waiver</form>';
    expect(requiredFromPage(html, false)).toEqual([
      'child_first_name',
      'child_last_name',
      'child_dob',
      'parent_name',
      'parent_email',
      'street_address',
      'parent_phone',
      'emergency_contact',
      'allergy_notes',
      'waiver',
    ]);
  });
});
