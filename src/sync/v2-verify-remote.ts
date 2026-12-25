/**
 * S2 read-only cloud snapshot verification. NO IndexedDB, localStorage,
 * V4 import, baseline update or automatic conflict resolution.
 *
 * The caller must pin a GET snapshot to a previously inspected revision and
 * verify BOTH transport SHA-256 and canonical workspace SHA-256 before the
 * crash-journaled pull executor may restore anything.
 */
import { assertRestorableWorkspaceV4, parseWorkspaceV4, workspaceFingerprintV4 } from './workspace-v4'
import { inflateV4 } from './v4-gzip'
import { sha256Hex } from './sha256-compat'
import type { WorkspaceSnapshotV4 } from './workspace-v4'
import type { RemoteBinarySnapshot, RemoteSnapshot, RemoteSyncMeta } from './types'

const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024
const SHA256 = /^[a-f0-9]{64}$/

async function digest(bytes: Uint8Array): Promise<string> {
  return sha256Hex(bytes)
}

function decodeBase64(encoded: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) ||
      encoded.length % 4 !== 0 ||
      encoded.length > Math.ceil(MAX_COMPRESSED_BYTES / 3) * 4 + 4) {
    throw new Error('V4 payload Base64 is invalid or exceeds the upload limit')
  }
  const binary = atob(encoded)
  if (btoa(binary).replace(/=+$/g, '') !== encoded.replace(/=+$/g, '')) {
    throw new Error('V4 payload Base64 is non-canonical')
  }
  const result = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) result[i] = binary.charCodeAt(i)
  if (result.byteLength > MAX_COMPRESSED_BYTES) throw new Error('V4 compressed snapshot too large')
  return result
}

export async function verifyDownloadedWorkspaceV4(
  expectedOwnerId: string,
  observedMeta: RemoteSyncMeta,
  remote: RemoteSnapshot | RemoteBinarySnapshot,
): Promise<WorkspaceSnapshotV4> {
  if (!expectedOwnerId || !expectedOwnerId.trim()) throw new Error('Missing V4 account owner')
  if (!observedMeta.hasData || !remote.hasData ||
      !Number.isSafeInteger(observedMeta.revision) ||
      remote.revision !== observedMeta.revision ||
      remote.clientFormatVersion !== 'qwerty-backup-v4' ||
      observedMeta.clientFormatVersion !== 'qwerty-backup-v4' ||
      !SHA256.test(observedMeta.logicalFingerprint || '') ||
      remote.logicalFingerprint !== observedMeta.logicalFingerprint ||
      !SHA256.test(observedMeta.payloadSha256 || '') ||
      remote.payloadSha256 !== observedMeta.payloadSha256 ||
      !['binary', 'base64'].includes(remote.payloadEncoding)) {
    throw new Error('V4 cloud metadata changed, is incomplete, or format unsupported')
  }
  const compressed = remote.payloadEncoding === 'binary'
    ? remote.payloadBytes : decodeBase64(remote.payloadBase64 || '')
  if (!(compressed instanceof Uint8Array) ||
      compressed.byteLength > MAX_COMPRESSED_BYTES ||
      compressed.byteLength !== remote.sizeBytes ||
      compressed.byteLength !== observedMeta.sizeBytes ||
      await digest(compressed) !== observedMeta.payloadSha256) {
    throw new Error('V4 cloud compressed payload checksum or size mismatch')
  }
  const json = await inflateV4(compressed)
  const snapshot = parseWorkspaceV4(json)
  assertRestorableWorkspaceV4(snapshot)
  if (snapshot.metadata.source.kind !== 'account' ||
      snapshot.metadata.source.accountId !== expectedOwnerId) {
    throw new Error('V4 downloaded snapshot owner mismatch')
  }
  if (await workspaceFingerprintV4(snapshot) !== remote.logicalFingerprint) {
    throw new Error('V4 downloaded canonical fingerprint mismatch')
  }
  return snapshot
}
