import type { JourneyPortal } from '../../matrix/types';
import { startAmilia } from './server';
import { AMILIA_SOURCES } from './sources';

export const portal: JourneyPortal = {
  id: 'amilia',
  platform: 'Amilia',
  sources: AMILIA_SOURCES,
  start: startAmilia,
};
