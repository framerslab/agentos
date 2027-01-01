/**
 * @module agentos/core/logging/gmiIdForLine
 */

/** How `GMIManager` begins the id of a GMI it makes. */
const MADE_HERE = 'gmi-instance-';

/** A GMI's id as a line may show it. `gmi()` names a GMI after its session, so only an id the runtime made is shown. */
export function gmiIdForLine(gmiId: string | undefined): string {
  return gmiId?.startsWith(MADE_HERE) ? gmiId : 'named by the host';
}
