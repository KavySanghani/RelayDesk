import { z } from "zod";

export const limits = {
  ownedWorkspaces: 8,
  workspaceBytes: 128 * 1024,
  pushItems: 25,
  pushBytes: 256 * 1024,
  pullItems: 100,
  pullBytes: 512 * 1024,
  rebootstrapBytes: 2 * 1024 * 1024,
  datasetBytes: 256 * 1024,
} as const;

const utf8 = new TextEncoder();
const postgresBigintMax = "9223372036854775807";
const postgresText = z.string().refine(
  (value) => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value),
  "Use well-formed Unicode without NUL characters.",
);

export const utf8ByteLength = (value: string): number => utf8.encode(value).length;

export function utf8String(maxBytes: number) {
  return postgresText.refine(
    (value) => utf8ByteLength(value) <= maxBytes,
    { message: "Text exceeds the UTF-8 byte limit." },
  );
}

export function boundedText(maxCharacters: number, minCharacters = 0) {
  return postgresText.refine((value) => {
    const length = Array.from(value).length;
    return length >= minCharacters && length <= maxCharacters;
  }, "Text length is outside its character bounds.");
}

export function jsonWithinBytes(value: unknown, maxBytes: number): boolean {
  const json = JSON.stringify(value);
  return json !== undefined && utf8ByteLength(json) <= maxBytes;
}

export const uuidSchema = z.uuidv4().transform((id) => id.toLowerCase());
export const utcTimestampSchema = z.iso.datetime();
export const schemaVersionSchema = z.int().min(1).max(2_147_483_647);
export const revisionSchema = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(
  (value) => value.length < postgresBigintMax.length || value <= postgresBigintMax,
  "Value exceeds PostgreSQL bigint.",
);
export const sequenceSchema = revisionSchema;
export const highWaterSchema = z.union([z.literal("0"), sequenceSchema]);
export const epochSchema = uuidSchema;
export const signedTokenSchema = z.string().min(1).max(2_048).regex(/^[A-Za-z0-9._~-]+$/);
export const workspaceStatusSchema = z.enum(["active", "archived"]);
export const workspaceRoleSchema = z.enum(["owner", "reviewer"]);
