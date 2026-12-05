import { actionSubmissionSchema } from "./actions.js";
import { canonicalJson } from "./canonical.js";
import { mutationSchema } from "./sync.js";

export const semanticHashVersion = 1;

// Hash the UTF-8 bytes of this string; device, replay grant, and cursor
// are bound by transport and authority checks outside the mutation hash.
export function serializeMutationHashInput(rawMutation: unknown): string {
  return canonicalJson({
    version: semanticHashVersion,
    mutation: mutationSchema.parse(rawMutation),
  });
}

export function serializeActionHashInput(rawAction: unknown): string {
  return canonicalJson({
    version: semanticHashVersion,
    action: actionSubmissionSchema.parse(rawAction),
  });
}
