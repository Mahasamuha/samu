import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  resolveCredential,
  type Candidate,
  type GrantCandidate,
} from "../src/resolution.js";

const own: Candidate = {
  credentialId: "own-cred",
  ownerId: "me",
  bifrostProviderKeyId: "pk-own",
};

function grant(
  grantId: string,
  granteeId: string | null,
  day: number,
  credentialId = `cred-${grantId}`,
): GrantCandidate {
  return {
    grantId,
    granteeId,
    createdAt: new Date(Date.UTC(2026, 0, day)),
    credentialId,
    ownerId: `owner-${grantId}`,
    bifrostProviderKeyId: `pk-${grantId}`,
  };
}

describe("resolveCredential", () => {
  test("nothing resolves to undefined", () => {
    assert.equal(resolveCredential(undefined, []), undefined);
  });

  test("an own credential beats every grant", () => {
    const r = resolveCredential(own, [
      grant("a", "me", 1),
      grant("w", null, 1),
    ]);
    assert.equal(r?.source, "own");
    assert.equal(r?.credentialId, "own-cred");
    assert.equal(r?.bifrostProviderKeyId, "pk-own");
  });

  test("an explicit grant beats a wildcard, even a newer explicit over an older wildcard", () => {
    const r = resolveCredential(undefined, [
      grant("w", null, 1),
      grant("e", "me", 20),
    ]);
    assert.equal(r?.source, "grant");
    assert.equal(r?.credentialId, "cred-e");
    assert.equal(r?.ownerId, "owner-e");
  });

  test("a wildcard grant applies when nothing else does", () => {
    const r = resolveCredential(undefined, [grant("w", null, 1)]);
    assert.equal(r?.source, "wildcard");
    assert.equal(r?.credentialId, "cred-w");
  });

  test("within a kind the oldest grant wins, whatever the input order", () => {
    const grants = [
      grant("c", "me", 3),
      grant("a", "me", 1),
      grant("b", "me", 2),
    ];
    assert.equal(resolveCredential(undefined, grants)?.credentialId, "cred-a");
    assert.equal(
      resolveCredential(undefined, [...grants].reverse())?.credentialId,
      "cred-a",
    );
    const wildcards = [grant("y", null, 5), grant("x", null, 4)];
    assert.equal(
      resolveCredential(undefined, wildcards)?.credentialId,
      "cred-x",
    );
  });

  test("equal ages tie-break on the lower grant id", () => {
    const grants = [grant("b", "me", 1), grant("a", "me", 1)];
    assert.equal(resolveCredential(undefined, grants)?.credentialId, "cred-a");
  });

  test("the result carries no grant bookkeeping", () => {
    const r = resolveCredential(undefined, [grant("a", "me", 1)]);
    assert.deepEqual(Object.keys(r!).sort(), [
      "bifrostProviderKeyId",
      "credentialId",
      "ownerId",
      "source",
    ]);
  });
});
