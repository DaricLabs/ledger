import { Sha256Hasher } from '../crypto/adapters/sha256-hasher.adapter.js';
import { EmptyMerkleTreeError } from '../errors/empty-merkle-tree.error.js';
import { fromHex, readVector, toHex } from '../testing/vectors.js';
import { merkleLeaf, merkleRoot, merkleRootOfLeaves } from './merkle-tree.js';

const { recordsHex, rootsSha256ByCount } = readVector<{
  recordsHex: string[];
  rootsSha256ByCount: string[];
}>('merkle.json');

const hasher = new Sha256Hasher();

/** The recursive definition of RFC 6962, to check the loop against. */
function referenceRoot(records: Uint8Array[]): Uint8Array {
  if (records.length === 1) {
    return hasher.hash(Uint8Array.of(0), records[0]);
  }
  let k = 1;
  while (k * 2 < records.length) {
    k *= 2;
  }
  return hasher.hash(
    Uint8Array.of(1),
    referenceRoot(records.slice(0, k)),
    referenceRoot(records.slice(k)),
  );
}

describe('merkleRoot', () => {
  it.each(rootsSha256ByCount.map((root, index) => ({ count: index + 1, root })))(
    'matches the reference tree of $count records',
    ({ count, root }) => {
      const records = recordsHex.slice(0, count).map((hex) => fromHex(hex));

      expect(toHex(merkleRoot(records, hasher))).toBe(root);
    },
  );

  it('matches the recursive definition for every size up to 70', () => {
    const records: Uint8Array[] = [];
    for (let size = 1; size <= 70; size += 1) {
      records.push(Uint8Array.of(size));
      expect(merkleRoot(records, hasher)).toEqual(referenceRoot(records));
    }
  });

  it('cannot be fooled by passing two inner hashes off as one record', () => {
    const records = [Uint8Array.of(1), Uint8Array.of(2)];
    const forged = Buffer.concat(records.map((record) => merkleRoot([record], hasher)));

    expect(merkleRoot([forged], hasher)).not.toEqual(merkleRoot(records, hasher));
  });

  it('refuses an empty tree', () => {
    expect(() => merkleRoot([], hasher)).toThrow(EmptyMerkleTreeError);
  });
});

describe('merkleRootOfLeaves', () => {
  it.each(rootsSha256ByCount.map((root, index) => ({ count: index + 1, root })))(
    'gives the root of $count records from their leaf hashes',
    ({ count, root }) => {
      const leaves = recordsHex.slice(0, count).map((hex) => merkleLeaf(fromHex(hex), hasher));

      expect(toHex(merkleRootOfLeaves(leaves, hasher))).toBe(root);
    },
  );

  it('refuses an empty list', () => {
    expect(() => merkleRootOfLeaves([], hasher)).toThrow(EmptyMerkleTreeError);
  });
});
