/**
 * Tests for src/reply-generator.ts — cleaning of model output.
 */

import { describe, it, expect } from "vitest";
import { cleanReply } from "../src/reply-generator.js";

describe("cleanReply", () => {
  it.each(["SKIP", "skip", " Skip "])("returns null when the model answers %j", (raw) => {
    expect(cleanReply(raw)).toBeNull();
  });

  it("keeps a reply that only mentions skipping", () => {
    expect(cleanReply("Skip to 12:30 for the drop")).toBe("Skip to 12:30 for the drop");
  });

  it("removes wrapping double quotes", () => {
    expect(cleanReply(' "This is a great set!" ')).toBe("This is a great set!");
  });

  it.each(['She said "amazing" music', "'Thank you!'", '"', ""])("leaves %j unchanged", (raw) => {
    expect(cleanReply(raw)).toBe(raw);
  });
});
