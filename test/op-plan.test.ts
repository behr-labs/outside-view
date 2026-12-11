import { describe, expect, it } from "vitest";
import { DEFAULT_TOKEN_SERVICE, planOp, TOKEN_SERVICE_VAR } from "../scripts/lib/op-plan.ts";

// Invented tokens and item names.
const TOKEN = "invented-token-123";
const OTHER = "invented-token-456";
const items = { "item-with-token": TOKEN, "item-empty": "  ", [DEFAULT_TOKEN_SERVICE]: OTHER };
const lookup = (service: string): string | undefined => (items as Record<string, string>)[service];
const noItems = (): string | undefined => undefined;
const withToken = (token: string) => ({
  ok: true,
  env: { OP_SERVICE_ACCOUNT_TOKEN: token, OP_BIOMETRIC_UNLOCK_ENABLED: "false" },
});

describe("running the 1Password CLI", () => {
  it("uses the default Keychain item when it holds a token", () => {
    expect(planOp({}, lookup)).toEqual(withToken(OTHER));
  });

  it("runs op as configured when the default item is absent", () => {
    expect(planOp({}, noItems)).toEqual({ ok: true, env: {} });
    expect(planOp({ [TOKEN_SERVICE_VAR]: " " }, noItems)).toEqual({ ok: true, env: {} });
  });

  it("uses the item named in the variable in place of the default", () => {
    expect(planOp({ [TOKEN_SERVICE_VAR]: "item-with-token" }, lookup)).toEqual(withToken(TOKEN));
  });

  it("fails closed when the named item is missing or empty", () => {
    for (const service of ["item-missing", "item-empty"]) {
      const plan = planOp({ [TOKEN_SERVICE_VAR]: service }, lookup);
      expect(plan.ok).toBe(false);
      if (!plan.ok) {
        expect(plan.message).toContain(service);
        expect(plan.message).not.toContain(TOKEN);
        expect(plan.message).not.toContain(OTHER);
      }
    }
  });
});
