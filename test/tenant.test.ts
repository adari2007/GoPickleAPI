import { describe, expect, it } from "vitest";
import {
  RESERVED_SLUGS, SLUG_RE, orgContext, s, schemaNameForSlug,
  DEFAULT_FEATURES, type Org
} from "../src/tenant.js";
import { signToken, signSuperToken } from "../src/auth.js";

describe("slug validation", () => {
  it.each(["acme", "acme-pickleball", "a1b", "club-42"])("accepts %s", (slug) => {
    expect(SLUG_RE.test(slug)).toBe(true);
  });

  it.each(["ab", "-acme", "acme-", "Acme", "a b", "a_b", "a".repeat(41), "", "acme--", "-"])(
    "rejects %s",
    (slug) => {
      expect(SLUG_RE.test(slug)).toBe(false);
    }
  );

  it("reserves platform words", () => {
    for (const w of ["orgs", "super", "health", "auth", "admin"]) {
      expect(RESERVED_SLUGS.has(w)).toBe(true);
    }
    expect(RESERVED_SLUGS.has("gopickle")).toBe(false);
  });

  it("derives safe schema names", () => {
    expect(schemaNameForSlug("acme-pickleball")).toBe("org_acme_pickleball");
    expect(() => schemaNameForSlug('x"; DROP SCHEMA public;--')).toThrow();
  });
});

describe("org context schema resolver", () => {
  const org: Org = {
    id: "o_test", slug: "acme", name: "Acme", logoUrl: null,
    theme: {}, features: DEFAULT_FEATURES, schemaName: "org_acme", status: "READY"
  };

  it("resolves the quoted schema inside a context", () => {
    orgContext.run(org, () => {
      expect(`${s}.users`).toBe('"org_acme".users');
    });
  });

  it("throws outside a context (tripwire)", () => {
    expect(() => `${s}.users`).toThrow(/No organization context/);
  });

  it("propagates through await", async () => {
    await orgContext.run(org, async () => {
      await new Promise((r) => setTimeout(r, 5));
      expect(`${s}.games`).toBe('"org_acme".games');
    });
  });
});

describe("tokens", () => {
  it("org and super tokens are distinct kinds", () => {
    const orgTok = signToken({ userId: "u_1", orgId: "o_1" });
    const superTok = signSuperToken({ superAdminId: "sa_1" });
    const decode = (t: string) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString());
    expect(decode(orgTok).kind).toBe("org");
    expect(decode(orgTok).orgId).toBe("o_1");
    expect(decode(superTok).kind).toBe("super");
  });
});
