import { describe, expect, it, vi } from 'vitest';
import type { GoogleFetch } from '~/lib/integrations/sync';
import { registrationPdfFixture } from '~/lib/registration/pdf-fixture.test-helper';
import {
  bodyHasUsefulContent,
  fetchGmailMessageBody,
  fetchGmailPlainMessage,
  plainTextIsStub,
} from './fetch-body';

function b64url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function fakeGoogleFetch(json: unknown, ok = true, status = 200): GoogleFetch {
  return vi
    .fn()
    .mockResolvedValue({ ok, status, json: async () => json }) as unknown as GoogleFetch;
}

describe('fetchGmailMessageBody', () => {
  it('extracts a top-level text/plain part', async () => {
    const googleFetch = fakeGoogleFetch({
      payload: { mimeType: 'text/plain', body: { data: b64url('Swim class cancelled Saturday.') } },
    });
    const body = await fetchGmailMessageBody('msg-1', 'token', googleFetch);
    expect(body).toBe('Swim class cancelled Saturday.');
  });

  it('finds a nested text/plain part under multipart/alternative, preferring it over html', async () => {
    const googleFetch = fakeGoogleFetch({
      payload: {
        mimeType: 'multipart/mixed',
        parts: [
          {
            mimeType: 'multipart/alternative',
            parts: [
              { mimeType: 'text/plain', body: { data: b64url('Plain version.') } },
              { mimeType: 'text/html', body: { data: b64url('<p>Html version.</p>') } },
            ],
          },
        ],
      },
    });
    const body = await fetchGmailMessageBody('msg-2', 'token', googleFetch);
    expect(body).toBe('Plain version.');
  });

  it('falls back to a tag-stripped text/html when no text/plain part exists', async () => {
    const googleFetch = fakeGoogleFetch({
      payload: {
        mimeType: 'multipart/alternative',
        parts: [
          {
            mimeType: 'text/html',
            body: { data: b64url('<div><p>Class <b>cancelled</b>.</p></div>') },
          },
        ],
      },
    });
    const body = await fetchGmailMessageBody('msg-3', 'token', googleFetch);
    expect(body).toBe('Class cancelled .');
  });

  it('returns an empty string when the message has no body data anywhere', async () => {
    const googleFetch = fakeGoogleFetch({ payload: { mimeType: 'multipart/mixed', parts: [] } });
    const body = await fetchGmailMessageBody('msg-4', 'token', googleFetch);
    expect(body).toBe('');
  });

  it('throws on a non-ok response', async () => {
    const googleFetch = fakeGoogleFetch({}, false, 404);
    await expect(fetchGmailMessageBody('msg-5', 'token', googleFetch)).rejects.toThrow(/404/);
  });

  it('requests format=full for the given message id', async () => {
    const googleFetch = fakeGoogleFetch({
      payload: { mimeType: 'text/plain', body: { data: b64url('x') } },
    });
    await fetchGmailMessageBody('msg-6', 'token-abc', googleFetch);
    expect(googleFetch).toHaveBeenCalledWith(
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/msg-6?format=full',
      'token-abc',
    );
  });

  it('encodes a message id that is not a bare token', async () => {
    const googleFetch = fakeGoogleFetch({
      payload: { mimeType: 'text/plain', body: { data: b64url('x') } },
    });
    await fetchGmailMessageBody('msg/6', 'token-abc', googleFetch);
    expect(googleFetch).toHaveBeenCalledWith(
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/msg%2F6?format=full',
      'token-abc',
    );
  });

  it('reads the HTML when the plain part is only an HTML-blocked stub', async () => {
    const googleFetch = fakeGoogleFetch({
      payload: {
        mimeType: 'multipart/alternative',
        parts: [
          { mimeType: 'text/plain', body: { data: b64url('email server blocked HTML') } },
          {
            mimeType: 'text/html',
            body: {
              data: b64url(
                '<p>Kids City pass for Saturday 9am. QR code attached for entry.</p>',
              ),
            },
          },
        ],
      },
    });
    await expect(fetchGmailMessageBody('msg-stub', 'token', googleFetch)).resolves.toBe(
      'Kids City pass for Saturday 9am. QR code attached for entry.',
    );
  });

  it('keeps a short real plain note even when HTML is also present', async () => {
    expect(plainTextIsStub('Plain version.', 'Html version.')).toBe(false);
    expect(bodyHasUsefulContent('Swim class cancelled Saturday.')).toBe(true);
    expect(bodyHasUsefulContent('email server blocked HTML')).toBe(false);
  });

  it('reads one PDF when the body has no useful content', async () => {
    const pdf = registrationPdfFixture(['Hanauma Bay reservation Friday 7am']);
    const googleFetch = vi.fn(async (url: string) => {
      if (url.includes('/attachments/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: pdf
              .toString('base64')
              .replace(/\+/g, '-')
              .replace(/\//g, '_')
              .replace(/=+$/, ''),
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          payload: {
            mimeType: 'multipart/mixed',
            parts: [
              { mimeType: 'text/plain', body: { data: b64url('email server blocked HTML') } },
              {
                mimeType: 'application/pdf',
                filename: 'reservation.pdf',
                body: { attachmentId: 'att-1', size: pdf.length },
              },
              {
                mimeType: 'application/pdf',
                filename: 'second.pdf',
                body: { attachmentId: 'att-2', size: pdf.length },
              },
            ],
          },
        }),
      };
    }) as unknown as GoogleFetch;
    const body = await fetchGmailMessageBody('msg-pdf', 'token', googleFetch);
    expect(body).toContain('Hanauma Bay reservation Friday 7am');
    expect(googleFetch).toHaveBeenCalledTimes(2);
    expect(googleFetch).toHaveBeenCalledWith(
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/msg-pdf/attachments/att-1',
      'token',
    );
  });
});

describe('fetchGmailPlainMessage', () => {
  it('returns the plain body and the From header from one full-message get', async () => {
    const googleFetch = fakeGoogleFetch({
      payload: {
        mimeType: 'text/plain',
        headers: [{ name: 'From', value: 'office@school.example.test' }],
        body: { data: b64url('Grade 2 camp week starts Monday.') },
      },
    });
    await expect(fetchGmailPlainMessage('msg-7', 'token', googleFetch)).resolves.toEqual({
      plain: 'Grade 2 camp week starts Monday.',
      from: 'office@school.example.test',
    });
  });
});
