import { AnchorHeader } from '../anchor/anchor-header.vo.js';
import { InvalidAnchorHeaderError } from '../errors/invalid-anchor-header.error.js';
import { InvalidSignerMessageError } from '../errors/invalid-signer-message.error.js';
import { readVector, toHeaderFields, type IHeaderVector } from '../testing/vectors.js';
import {
  encodeSignAnchorRequest,
  encodeSignedAnchor,
  parseSignAnchorRequest,
  parseSignedAnchor,
  type ISignAnchorRequest,
} from './signer-messages.js';

const { anchors } = readVector<{ anchors: { header: IHeaderVector }[] }>('anchor-chain.json');
const [first, second] = anchors.map(({ header }) =>
  AnchorHeader.reconstitute(toHeaderFields(header)),
);

const previous = { header: first, signature: Uint8Array.of(1, 2, 3, 4) };
const request: ISignAnchorRequest = {
  organizationId: first.organizationId,
  ledgerId: first.ledgerId,
  toSeq: 3n,
  root: second.root,
  hashAlgorithm: 'sha-256',
  previous,
};

const validRequest = JSON.parse(encodeSignAnchorRequest(request)) as {
  previous: { header: object; signature: string };
};

/** The valid request with some members replaced (`undefined` removes one). */
function requestWith(overrides: object, header: object = {}): string {
  const { previous: anchor } = validRequest;
  return JSON.stringify({
    ...validRequest,
    previous: { ...anchor, header: { ...anchor.header, ...header } },
    ...overrides,
  });
}

describe('signer messages', () => {
  it('round-trips a request', () => {
    const parsed = parseSignAnchorRequest(encodeSignAnchorRequest(request));

    expect(parsed).toEqual(request);
    expect(parsed.previous?.header.encode()).toEqual(first.encode());
  });

  it('round-trips a request for the first anchor', () => {
    const genesis = { ...request, previous: null };

    expect(parseSignAnchorRequest(encodeSignAnchorRequest(genesis))).toEqual(genesis);
  });

  it('round-trips a signed anchor', () => {
    const anchor = { header: second, signature: Uint8Array.of(9, 8, 7) };

    const parsed = parseSignedAnchor(encodeSignedAnchor(anchor));

    expect(parsed.header.encode()).toEqual(second.encode());
    expect(parsed.signature).toEqual(anchor.signature);
  });

  it.each<[string, string]>([
    ['text that is not JSON', '{'],
    ['an array', '[]'],
    ['an unknown member', requestWith({ fromSeq: '3' })],
    ['a missing member', requestWith({ toSeq: undefined })],
    ['a number for a seq', requestWith({ toSeq: 3 })],
    ['a seq with a leading zero', requestWith({ toSeq: '03' })],
    ['an array for a text', requestWith({ hashAlgorithm: ['sha-256'] })],
    ['uppercase hex', requestWith({ root: 'AB'.repeat(32) })],
    ['hex with junk at the end', requestWith({ root: `${'ab'.repeat(32)}zz` })],
    ['an empty root', requestWith({ root: '' })],
    ['a text for the scheme version', requestWith({}, { schemeVersion: '1' })],
    ['an unknown header member', requestWith({}, { domain: 'daric.ledger.anchor' })],
    [
      'base64 without padding',
      requestWith({ previous: { ...validRequest.previous, signature: 'AQIDBA' } }),
    ],
  ])('refuses %s', (_name, text) => {
    expect(() => parseSignAnchorRequest(text)).toThrow(InvalidSignerMessageError);
  });

  it('applies the header rules to the previous anchor', () => {
    expect(() => parseSignAnchorRequest(requestWith({}, { keyId: '../key' }))).toThrow(
      InvalidAnchorHeaderError,
    );
  });
});
