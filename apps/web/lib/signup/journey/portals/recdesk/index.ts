import type { JourneyPortal } from '../../matrix/types';
import { startRecDesk } from './server';
import { RECDESK_SOURCES } from './sources';

export const portal: JourneyPortal = {
  id: 'recdesk',
  platform: 'RecDesk',
  sources: RECDESK_SOURCES,
  start: startRecDesk,
};
