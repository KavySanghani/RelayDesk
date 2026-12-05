import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, unlink } from "node:fs/promises";
import { dirname } from "node:path";

async function readKey(path: string): Promise<string | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.size !== 64 || file.mode & 0o077) throw new Error("Invalid local signing key file.");
    const value = await handle.readFile("ascii");
    if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("Invalid local signing key.");
    return value;
  } finally {
    await handle.close();
  }
}

async function publishKey(path: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(randomBytes(32).toString("hex"), "ascii");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(temporary, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  } finally {
    await unlink(temporary);
  }
}

export async function localSigningKey(path: string): Promise<string> {
  let key = await readKey(path);
  if (!key) {
    await publishKey(path);
    key = await readKey(path);
  }
  if (!key) throw new Error("Local signing key publication failed.");
  const directory = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  return key;
}
