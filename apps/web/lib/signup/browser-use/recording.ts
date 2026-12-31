import type { BrowserUseApi } from './client';
import { browserUseRecordEnabled } from './flag';

/**
 * The recording Browser Use holds for a browser. `recordingId` is that browser's id:
 * the API keys the video on it. The presigned `recordingUrl` is a credential and is
 * never returned, logged, or written to audit.
 */
export interface BrowserUseRecordingNote {
  recordingId: string;
  recordingAvailable: boolean | null;
  recordingReady: boolean;
}

/**
 * When `BROWSER_USE_RECORD_ENABLED` is on, read the recording Browser Use has for this
 * browser and log its id. Flag off: no lookup. A missing browser or a failed read is
 * named; the run's outcome is unchanged.
 */
export async function noteBrowserUseRecording(
  api: BrowserUseApi,
  browserId: string | null,
): Promise<BrowserUseRecordingNote | null> {
  if (!browserUseRecordEnabled()) return null;
  if (!browserId) {
    console.info({ absent: 'browserId' }, 'browser use: recording id missing');
    return null;
  }
  try {
    const browser = await api.getBrowser(browserId);
    const note: BrowserUseRecordingNote = {
      recordingId: browserId,
      recordingAvailable: browser.recordingAvailable,
      recordingReady: browser.recordingReady,
    };
    console.info(note, 'browser use: session recording');
    return note;
  } catch (error) {
    console.warn(
      {
        recordingId: browserId,
        err: error instanceof Error ? error.name : 'unknown',
      },
      'browser use: recording lookup failed',
    );
    return { recordingId: browserId, recordingAvailable: null, recordingReady: false };
  }
}
