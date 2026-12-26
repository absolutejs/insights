/**
 * The browser tracker's hand-over between page loads: what one page could
 * not send, the next page in the same tab sends, unless consent went away.
 */
import { describe, expect, test } from "bun:test";
import { createBrowserTracker, type BrowserEvent } from "../src/browser";

const memoryStorage = () => {
  const items = new Map<string, string>();

  return {
    getItem: (key: string) => items.get(key) ?? null,
    items,
    removeItem: (key: string) => {
      items.delete(key);
    },
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
  };
};

/* Queued by a version before events had ids. */
const leftOver: Omit<BrowserEvent, "id">[] = [
  { at: 1, name: "page.viewed", path: "/portal/projects", sessionId: "tab-1" },
];

describe("between page loads", () => {
  test("the next page sends what the last one queued, in the same session", async () => {
    const storage = memoryStorage();
    storage.setItem("absolute-insights-queue", JSON.stringify(leftOver));
    storage.setItem("absolute-insights-session", "tab-1");
    const sent: BrowserEvent[][] = [];
    const tracker = createBrowserTracker({
      enabled: () => true,
      storage,
      transport: async (batch) => {
        sent.push(batch);
      },
    });
    await tracker.flush();
    await tracker.stop();

    expect(tracker.sessionId).toBe("tab-1");
    expect(sent).toEqual([
      leftOver.map((event) => ({ ...event, id: expect.any(String) })),
    ]);
    expect(storage.items.has("absolute-insights-queue")).toBe(false);
  });

  test("nothing left over is sent once consent is withdrawn", async () => {
    const storage = memoryStorage();
    storage.setItem("absolute-insights-queue", JSON.stringify(leftOver));
    const sent: BrowserEvent[][] = [];
    const tracker = createBrowserTracker({
      enabled: () => false,
      storage,
      transport: async (batch) => {
        sent.push(batch);
      },
    });
    await tracker.flush();

    expect(sent).toEqual([]);
    expect(storage.items.has("absolute-insights-queue")).toBe(false);
  });

  test("a corrupt copy is ignored", async () => {
    const storage = memoryStorage();
    storage.setItem("absolute-insights-queue", "{not json");
    const sent: BrowserEvent[][] = [];
    const tracker = createBrowserTracker({
      enabled: () => true,
      storage,
      transport: async (batch) => {
        sent.push(batch);
      },
    });
    await tracker.flush();

    expect(sent).toEqual([]);
  });
});

describe("failed sends", () => {
  test("a batch refused for good is dropped and the next one goes; a passing refusal is retried", async () => {
    const original = globalThis.window;
    const originalDocument = globalThis.document;
    const listeners = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    globalThis.window = { ...listeners, location: { pathname: "/p" } } as never;
    globalThis.document = { ...listeners, visibilityState: "visible" } as never;
    const namesSent = async (answer: () => unknown) => {
      const names: string[][] = [];
      const tracker = createBrowserTracker({
        enabled: () => true,
        flushIntervalMs: 0,
        storage: null,
        transport: async (batch) => {
          names.push(batch.map(({ name }) => name));

          return names.length === 1 ? answer() : { data: 1, error: null };
        },
      });
      tracker.track("first");
      await tracker.flush();
      tracker.track("second");
      await tracker.flush();
      await tracker.stop();

      return names;
    };
    const thrown = (status?: number) => () => {
      throw Object.assign(new Error("no"), status ? { status } : {});
    };
    try {
      for (const status of [400, 401, 403, 422])
        for (const answer of [
          () => ({ data: null, error: { status }, status }),
          () => new Response(null, { status }),
          thrown(status),
        ])
          expect(await namesSent(answer)).toEqual([["first"], ["second"]]);
      for (const answer of [
        ...[408, 425, 429, 500, 503].flatMap((status) => [
          () => ({ data: null, error: { status }, status }),
          () => new Response(null, { status }),
          thrown(status),
        ]),
        thrown(),
      ])
        expect(await namesSent(answer)).toEqual([
          ["first"],
          ["first", "second"],
        ]);
    } finally {
      globalThis.window = original;
      globalThis.document = originalDocument;
    }
  });
  test("a failed batch is kept with its ids and sent again after the interval", async () => {
    const original = globalThis.window;
    const originalDocument = globalThis.document;
    const listeners = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    globalThis.window = { ...listeners, location: { pathname: "/p" } } as never;
    globalThis.document = { ...listeners, visibilityState: "visible" } as never;
    const sent: BrowserEvent[][] = [];
    let down = true;
    const tracker = createBrowserTracker({
      enabled: () => true,
      flushIntervalMs: 20,
      storage: null,
      transport: async (batch) => {
        sent.push(batch);
        // An Eden Treaty result: a failed request resolves with an error.
        return down
          ? { data: null, error: { status: 503 } }
          : { data: 1, error: null };
      },
    });
    try {
      tracker.track("deal.created");
      await tracker.flush();
      await tracker.flush(); // inside the interval: not resent yet
      expect(sent).toHaveLength(1);
      down = false;
      await Bun.sleep(25);
      await tracker.flush();
      expect(sent).toHaveLength(2);
      expect(sent[1]?.[0]?.id).toBe(sent[0]?.[0]?.id ?? "missing");
      await tracker.flush();
      expect(sent).toHaveLength(2);
    } finally {
      await tracker.stop().catch(() => undefined);
      globalThis.window = original;
      globalThis.document = originalDocument;
    }
  });
});
