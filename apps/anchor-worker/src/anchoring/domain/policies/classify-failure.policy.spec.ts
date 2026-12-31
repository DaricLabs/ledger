import { CanonicalizationError, InvalidAnchorHeaderError } from '@ledger/anchoring';
import { AnchorNotStoredError } from '../errors/anchor-not-stored.error.js';
import { LogRangeIncompleteError } from '../errors/log-range-incomplete.error.js';
import { PreviousAnchorUntrustedError } from '../errors/previous-anchor-untrusted.error.js';
import { SignedAnchorRejectedError } from '../errors/signed-anchor-rejected.error.js';
import { SignerRefusedError } from '../errors/signer-refused.error.js';
import { SignerUnavailableError } from '../errors/signer-unavailable.error.js';
import { classifyFailure } from './classify-failure.policy.js';

describe('classifyFailure', () => {
  it.each([
    new LogRangeIncompleteError(1n, 2n),
    new PreviousAnchorUntrustedError('KEY_REVOKED'),
    new SignerRefusedError('PREVIOUS_ANCHOR_REFUSED', 'no'),
    new CanonicalizationError('bad number'),
    new InvalidAnchorHeaderError('bad field'),
  ])('blames the ledger for $name', (error) => {
    expect(classifyFailure(error)).toBe('blocked');
  });

  it.each([new SignerUnavailableError('down'), new SignedAnchorRejectedError('wrong key', 'ab')])(
    'blames the signer for $name',
    (error) => {
      expect(classifyFailure(error)).toBe('signer');
    },
  );

  it.each([
    new AnchorNotStoredError('ab', { cause: new Error('database') }),
    new Error('connection refused'),
    'not even an error',
  ])('calls anything else internal: %s', (error) => {
    expect(classifyFailure(error)).toBe('internal');
  });
});
