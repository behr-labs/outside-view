// How to run the 1Password CLI. Pure, so it can be tested without a Keychain.
//
// `op` runs as a 1Password service account when a macOS Keychain item holds
// that account's token. The item is looked up by name: OP_TOKEN_KEYCHAIN_SERVICE
// if set, otherwise the default name below. With a token, `op` never uses the
// 1Password desktop app.
//
// - Item named in the variable, but missing or empty: the read fails. It does
//   not fall back to the desktop app, which would ask for a fingerprint and,
//   once approved, give access to every vault.
// - Default item absent: `op` runs as it is configured on the machine. Where
//   the machine's settings give `op` no account (as in an agent session whose
//   OP_CONFIG_DIR points at an empty folder), that also fails.

export const TOKEN_SERVICE_VAR = "OP_TOKEN_KEYCHAIN_SERVICE";
export const DEFAULT_TOKEN_SERVICE = "1pass-service-account";

/** Returns the token held in a Keychain item, or undefined if there is none. */
export type TokenLookup = (service: string) => string | undefined;

export type OpPlan =
  | { readonly ok: true; readonly env: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly message: string };

export function planOp(env: Readonly<Record<string, string | undefined>>, lookup: TokenLookup): OpPlan {
  const named = env[TOKEN_SERVICE_VAR]?.trim() ?? "";
  const service = named !== "" ? named : DEFAULT_TOKEN_SERVICE;
  const token = lookup(service)?.trim() ?? "";
  if (token !== "") {
    return { ok: true, env: { OP_SERVICE_ACCOUNT_TOKEN: token, OP_BIOMETRIC_UNLOCK_ENABLED: "false" } };
  }
  if (named === "") {
    return { ok: true, env: {} };
  }
  // Names the Keychain item, never a value: nothing was read.
  return {
    ok: false,
    message:
      `${TOKEN_SERVICE_VAR} names the Keychain item "${service}", but it holds no token. ` +
      "Not falling back to the 1Password app.",
  };
}
