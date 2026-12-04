import type { JourneyPortal } from '../../matrix/types';
import { startSportsPlus } from './server';
import { SPORTSPLUS_SOURCES } from './sources';

export const portal: JourneyPortal = {
  id: 'sportsplus',
  platform: 'SportsPlus',
  sources: SPORTSPLUS_SOURCES,
  start: startSportsPlus,
};
