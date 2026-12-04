import type { JourneyPortal } from '../../matrix/types';
import { startCivicRec } from './server';
import { CIVICREC_SOURCES } from './sources';

export const portal: JourneyPortal = {
  id: 'civicrec',
  platform: 'CivicRec',
  sources: CIVICREC_SOURCES,
  start: startCivicRec,
};
