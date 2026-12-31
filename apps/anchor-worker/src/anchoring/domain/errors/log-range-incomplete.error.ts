import { AnchorBlockedError } from './anchor-blocked.error.js';

/** The journal has a hole: entries that should be there were not returned. */
export class LogRangeIncompleteError extends AnchorBlockedError {
  readonly code = 'LOG_RANGE_INCOMPLETE';

  constructor(fromSeq: bigint, toSeq: bigint) {
    super(`Journal entries are missing between seq ${fromSeq} and ${toSeq}`);
  }
}
