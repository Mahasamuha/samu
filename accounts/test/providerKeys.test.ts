import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { ProviderKeySweep } from "../src/providerKeys.js";

const U1 = "5ce35ea1-c23f-416f-9cd4-697c2d61b7b9";
const U2 = "8afdba00-1111-4222-8333-444455556666";

let logs: string[];
beforeEach(() => {
  logs = [];
  mock.method(console, "log", (line: string) => void logs.push(line));
});
afterEach(() => mock.restoreAll());

function setup(options: {
  inBifrost: string[];
  /** Known to the database at the first read, then at the second. */
  known: string[][];
  pinned?: Record<string, string[]>;
}) {
  const events: string[] = [];
  let reads = 0;
  const sweep = new ProviderKeySweep({
    settleMs: 0,
    bifrost: {
      listProviderKeyIds: () => Promise.resolve(options.inBifrost),
      deleteProviderKey: (id) => {
        events.push(`delete ${id}`);
        return Promise.resolve();
      },
    },
    store: {
      knownProviderKeyIds: () =>
        Promise.resolve(
          new Set(options.known[Math.min(reads++, options.known.length - 1)]),
        ),
      principalsPinnedTo: (id) => Promise.resolve(options.pinned?.[id] ?? []),
    },
    virtualKeys: {
      repin: (ids) => {
        events.push(`repin ${ids.join(",")}`);
        return Promise.resolve();
      },
    },
  });
  return { sweep, events };
}

describe("ProviderKeySweep", () => {
  test("deletes a key no credential points at, after re-pinning whoever is pinned to it", async () => {
    const { sweep, events } = setup({
      inBifrost: [`anthropic-${U1}`, `anthropic-${U2}`],
      known: [[`anthropic-${U2}`]],
      pinned: { [`anthropic-${U1}`]: ["p1", "p2"] },
    });
    assert.equal(await sweep.run(), 1);
    assert.deepEqual(events, ["repin p1,p2", `delete anthropic-${U1}`]);
    assert.match(logs.join("\n"), /provider_key_orphan_deleted/);
    assert.match(logs.join("\n"), new RegExp(`anthropic-${U1}`));
  });

  test("never touches keys that don't match accounts' naming", async () => {
    const { sweep, events } = setup({
      inBifrost: [
        "anthropic-main",
        "anthropic-not-a-uuid",
        `other-${U1}`,
        `anthropic-${U1.toUpperCase()}`,
      ],
      known: [[]],
    });
    assert.equal(await sweep.run(), 0);
    assert.deepEqual(events, []);
  });

  test("a key that a credential row claims after the settle wait (a write in flight) is kept", async () => {
    const { sweep, events } = setup({
      inBifrost: [`anthropic-${U1}`],
      known: [[], [`anthropic-${U1}`]],
    });
    assert.equal(await sweep.run(), 0);
    assert.deepEqual(events, []);
  });

  test("with nothing to delete it doesn't wait or touch anything", async () => {
    const { sweep, events } = setup({ inBifrost: [], known: [[]] });
    assert.equal(await sweep.run(), 0);
    assert.deepEqual(events, []);
  });

  test("a failed re-pin stops before the key is deleted", async () => {
    const sweep = new ProviderKeySweep({
      settleMs: 0,
      bifrost: {
        listProviderKeyIds: () => Promise.resolve([`anthropic-${U1}`]),
        deleteProviderKey: () => assert.fail("must not delete"),
      },
      store: {
        knownProviderKeyIds: () => Promise.resolve(new Set()),
        principalsPinnedTo: () => Promise.resolve(["p1"]),
      },
      virtualKeys: { repin: () => Promise.reject(new Error("bifrost down")) },
    });
    await assert.rejects(sweep.run(), /bifrost down/);
  });
});
