import type { LineRow } from './types';
import type { RegionData } from './workflow';

/**
 * Director's note that it could not apply the saved proofread to a region, while the
 * region still shows the text Director saw and is unapproved. Editing the source or
 * English, or approving the region, settles it.
 */
export function directorUnresolvedNote(
  line: Pick<LineRow, 'source' | 'body' | 'status'>,
  region: Pick<RegionData, 'directorUnresolved'> | undefined,
): string | undefined {
  const note = region?.directorUnresolved;
  if (!note || line.status === 'approved') return undefined;
  if ((line.source ?? '') !== note.source || (line.body ?? '') !== note.body) return undefined;
  return note.message;
}

export const DIRECTOR_UNRESOLVED_HINT =
  "Director couldn't apply the saved proofread to this region. Enter its source and English by hand.";
