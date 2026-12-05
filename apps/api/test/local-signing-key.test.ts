import { chmod, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { localSigningKey } from "../src/sync/local-signing-key.js";

test("publishes a stable private local signing key across concurrent starts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relaydesk-signing-"));
  const path = join(directory, "sync.key");
  try {
    const keys = await Promise.all(Array.from({ length: 4 }, () => localSigningKey(path)));
    expect(keys.every((key) => /^[0-9a-f]{64}$/.test(key) && key === keys[0])).toBe(true);
    expect((await localSigningKey(path)) === keys[0]).toBe(true);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const alias = join(directory, "alias.key");
    await symlink(path, alias);
    await expect(localSigningKey(alias)).rejects.toMatchObject({ code: "ELOOP" });
    await chmod(path, 0o644);
    await expect(localSigningKey(path)).rejects.toThrow("Invalid local signing key file.");
  } finally {
    await rm(directory, { recursive: true });
  }
});
