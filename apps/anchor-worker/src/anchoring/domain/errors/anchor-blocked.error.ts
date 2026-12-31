import { DomainError } from '@ledger/domain';

/**
 * Something about one ledger stops it from being anchored: its stored data, or
 * the signer's refusal of it. Trying again does not help until someone looks.
 */
export abstract class AnchorBlockedError extends DomainError {}
