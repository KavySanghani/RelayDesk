import { canonicalJson, limits, utf8ByteLength } from "@relaydesk/contracts";
import type { PersistedSeal, SealBinding } from "../storage/types.js";

function matchesBinding(left: SealBinding, right: SealBinding): boolean {
  return left.deviceId === right.deviceId && left.epoch === right.epoch && left.replayGrant === right.replayGrant;
}

export class SealedBatch {
  private readonly prefix: string;
  private readonly suffix: string;
  private bytes: number;
  readonly seals: PersistedSeal[] = [];

  constructor(private readonly binding: SealBinding) {
    // The mutation subdocuments come from the persisted immutable bytes.
    this.prefix = `{"deviceId":${canonicalJson(binding.deviceId)},"mutations":[`;
    this.suffix = `],"replayGrant":${canonicalJson(binding.replayGrant)}}`;
    this.bytes = utf8ByteLength(this.prefix + this.suffix);
  }

  add(seal: PersistedSeal): boolean {
    const separatorBytes = this.seals.length === 0 ? 0 : 1;
    const bytes = this.bytes + utf8ByteLength(seal.canonicalBytes) + separatorBytes;
    if (!matchesBinding(this.binding, seal.wire) || this.seals.length >= limits.pushItems || bytes > limits.pushBytes) {
      return false;
    }
    this.bytes = bytes;
    this.seals.push(seal);
    return true;
  }

  body(): string {
    return this.prefix + this.seals.map(({ canonicalBytes }) => canonicalBytes).join(",") + this.suffix;
  }
}
