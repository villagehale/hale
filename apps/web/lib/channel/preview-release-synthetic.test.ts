import type { Database } from '@hale/db';
import { describe, expect, it } from 'vitest';
import { SYNTHETIC_PROBE_PREFIX } from '~/lib/channels/phone';
import {
  PROD_SUPABASE_PROJECT_REF,
  handlePreviewReleaseSynthetic,
  isReservedSyntheticNumber,
  previewConnectionPointsAtProd,
  releaseCandidateNumbers,
  reservedSyntheticNumbers,
  syntheticProbeNumber,
} from './preview-release-synthetic';

const SECRET = 'preview-release-test-secret';
const ON = {
  VERCEL_ENV: 'preview',
  PREVIEW_CAPTURE_TRANSPORT: 'on',
  PREVIEW_FAKE_INBOUND_SECRET: SECRET,
  DATABASE_URL:
    'postgres://postgres.previewprojectrefxx:secret@aws-0-ca-central-1.pooler.supabase.com:6543/postgres',
};

const PROD_POOLER = `postgres://postgres.${PROD_SUPABASE_PROJECT_REF}:secret@aws-0-ca-central-1.pooler.supabase.com:6543/postgres`;
const PROD_DIRECT = `postgres://postgres:secret@db.${PROD_SUPABASE_PROJECT_REF}.supabase.co:5432/postgres`;

function post(body: unknown, secret: string | null = SECRET): Request {
  return new Request('https://preview.example/api/channels/preview/release-synthetic', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(secret ? { authorization: `Bearer ${secret}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

function untouchedDatabase(): Database {
  return new Proxy({} as Database, {
    get() {
      throw new Error('database touched');
    },
  });
}

describe('preview release synthetic guards', () => {
  it('refuses unless VERCEL_ENV is preview', async () => {
    const database = untouchedDatabase();
    for (const vercelEnv of ['production', 'development', undefined]) {
      const res = await handlePreviewReleaseSynthetic(post({ dryRun: true }), {
        database,
        env: { ...ON, VERCEL_ENV: vercelEnv, DATABASE_URL: PROD_DIRECT },
      });
      expect(res.status).toBe(404);
      expect(await res.text()).toBe('');
    }
  });

  it('refuses a connection aimed at the prod Supabase project', async () => {
    const database = untouchedDatabase();
    const cases = [
      { ...ON, DATABASE_URL: PROD_POOLER },
      { ...ON, DATABASE_URL: PROD_DIRECT },
      { ...ON, DATABASE_URL: ON.DATABASE_URL, DATABASE_DIRECT_URL: PROD_DIRECT },
      { ...ON, DATABASE_URL: PROD_POOLER.toUpperCase() },
    ];
    for (const env of cases) {
      expect(previewConnectionPointsAtProd(env)).toBe(true);
      const res = await handlePreviewReleaseSynthetic(post({ dryRun: false }), {
        database,
        env,
      });
      expect(res.status).toBe(404);
      expect(await res.text()).toBe('');
    }
  });

  it('does not treat a different project ref as prod', async () => {
    expect(previewConnectionPointsAtProd(ON)).toBe(false);
    const outcome = await handlePreviewReleaseSynthetic(post({ dryRun: true }), {
      database: untouchedDatabase(),
      env: ON,
    }).then(
      (res) => res.status,
      (err: unknown) => (err instanceof Error ? err.message : 'threw'),
    );
    expect(outcome === 404).toBe(false);
  });

  it('never selects reserved numbers', () => {
    const selected = releaseCandidateNumbers();
    const reserved = reservedSyntheticNumbers();
    const selectedSet = new Set(selected);
    expect(selected).toHaveLength(10_000 - 102);
    expect(reserved).toHaveLength(102);
    expect(syntheticProbeNumber(10_000)).toBeNull();
    expect(syntheticProbeNumber(-1)).toBeNull();

    for (let line = 100; line <= 199; line += 1) {
      const phone = syntheticProbeNumber(line);
      expect(phone).toBeTruthy();
      expect(selectedSet.has(phone as string)).toBe(false);
      expect(isReservedSyntheticNumber(phone as string)).toBe(true);
    }
    for (const phone of ['+14375550201', '+14375550202']) {
      expect(selectedSet.has(phone)).toBe(false);
      expect(isReservedSyntheticNumber(phone)).toBe(true);
      expect(reserved).toContain(phone);
    }
    for (const phone of [
      '+14375550000',
      '+14375550099',
      '+14375550200',
      '+14375550203',
      '+14375559999',
    ]) {
      expect(selectedSet.has(phone)).toBe(true);
      expect(isReservedSyntheticNumber(phone)).toBe(false);
      expect(phone.startsWith(SYNTHETIC_PROBE_PREFIX)).toBe(true);
    }

    const union = new Set([...selected, ...reserved]);
    expect(union.size).toBe(10_000);
    for (const phone of selected) {
      expect(isReservedSyntheticNumber(phone)).toBe(false);
      expect(phone.startsWith(SYNTHETIC_PROBE_PREFIX)).toBe(true);
      expect(phone).toHaveLength(12);
    }
    const sorted = [...selected].sort();
    expect(selected).toEqual(sorted);
  });
});
