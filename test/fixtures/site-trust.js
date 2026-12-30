import { generateKeyPairSync, sign } from 'node:crypto';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');

export function siteTrustFixture(origin) {
  const now = () => Date.parse('2026-12-12T08:00:00Z');
  function registry({ version = 1, expiresAt = '2027-03-01', entries = [[origin, 'verified']] } = {}) {
    const manifest = { version, expiresAt, sites: entries.map(([origin, status, metadata]) => ({
      ...metadata,
      origin, status, reviewedAt: '2026-12-10', source: 'https://publisher.example/announcement',
    })) };
    const signature = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString('base64');
    return JSON.stringify({ manifest, signature });
  }
  return { publicKey, bootstrap: registry(), now, registry };
}
