/**
 * Tests for src/drafts.ts — draft queue and AI disclosure.
 */

import { describe, it, expect } from "vitest";
import { DraftQueue, withDisclosure } from "../src/drafts.js";

describe("DraftQueue", () => {
  it("gives a draft out only once", () => {
    const queue = new DraftQueue();
    const { id } = queue.add("c1", "Hello");
    expect(queue.take(id)?.text).toBe("Hello");
    expect(queue.take(id)).toBeUndefined();
  });

  it("keeps one draft per comment, the latest", () => {
    const queue = new DraftQueue();
    const first = queue.add("c1", "First");
    const second = queue.add("c1", "Second");
    expect(queue.list()).toEqual([second]);
    expect(queue.take(first.id)).toBeUndefined();
  });

  it("does not restore a draft that a newer one replaced", () => {
    const queue = new DraftQueue();
    const taken = queue.take(queue.add("c1", "Old").id)!;
    const newer = queue.add("c1", "New");
    queue.restore(taken);
    expect(queue.list()).toEqual([newer]);
  });
});

describe("withDisclosure", () => {
  it("appends the disclosure once", () => {
    const once = withDisclosure("Thanks!", "(AI-assisted reply)");
    expect(once).toBe("Thanks!\n\n(AI-assisted reply)");
    expect(withDisclosure(once, "(AI-assisted reply)")).toBe(once);
  });

  it("leaves the text alone when the disclosure is empty", () => {
    expect(withDisclosure("Thanks!", "")).toBe("Thanks!");
  });
});
