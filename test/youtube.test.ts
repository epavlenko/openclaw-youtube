/**
 * Tests for src/youtube.ts — YouTube API wrapper.
 *
 * These test the pure logic functions (formatThreadForPrompt),
 * and verify the filtering logic with mock data.
 */

import { describe, it, expect } from "vitest";
import type { youtube_v3 } from "googleapis";
import { formatThreadForPrompt, postReply } from "../src/youtube.js";
import type { Comment, ThreadReply } from "../src/types.js";

describe("youtube", () => {
  describe("formatThreadForPrompt", () => {
    const comment: Comment = {
      id: "Ugx123",
      text: "Love this set!",
      author: "FanUser",
      published: "2026-02-10T08:00:00Z",
      replyCount: 2,
    };

    it("formats a standalone comment (no thread)", () => {
      const result = formatThreadForPrompt(comment, []);
      expect(result).toBe("@FanUser: Love this set!");
    });

    it("formats a comment with replies", () => {
      const thread: ThreadReply[] = [
        { author: "ExampleChannel", text: "Thank you!", isOurs: true, published: "2026-02-10T09:00:00Z" },
        { author: "FanUser", text: "Can't wait for the next one", isOurs: false, published: "2026-02-10T10:00:00Z" },
      ];

      const result = formatThreadForPrompt(comment, thread);
      expect(result).toContain("@FanUser: Love this set!");
      expect(result).toContain("@ExampleChannel (you): Thank you!");
      expect(result).toContain("@FanUser: Can't wait for the next one");
    });

    it("indents thread replies with two spaces", () => {
      const thread: ThreadReply[] = [
        { author: "OtherUser", text: "Amazing!", isOurs: false, published: "2026-02-10T09:00:00Z" },
      ];

      const lines = formatThreadForPrompt(comment, thread).split("\n");
      expect(lines[0]).not.toMatch(/^\s/); // Top-level is not indented
      expect(lines[1]).toMatch(/^  /); // Reply is indented
    });
  });
});

describe("postReply", () => {
  const silent = { info: () => {}, warn: () => {}, debug: () => {} };
  const post = (insert: () => Promise<unknown>) =>
    postReply({ comments: { insert } } as unknown as youtube_v3.Youtube, "c1", "Hi", silent);
  const fail = (props: object) => () => Promise.reject(Object.assign(new Error("failed"), props));

  it("reports a confirmed reply as posted", async () => {
    expect(await post(async () => ({}))).toBe("posted");
  });

  it.each([400, 401, 403, 404, 429])("reports HTTP %i as rejected", async (status) => {
    expect(await post(fail({ response: { status } }))).toBe("rejected");
  });

  // The server may have saved the reply before the failure
  it.each([
    ["HTTP 500", { response: { status: 500 } }],
    ["HTTP 503", { response: { status: 503 } }],
    ["HTTP 408", { response: { status: 408 } }],
    ["a dropped connection", { code: "ECONNRESET" }],
    ["a timeout", { code: "ETIMEDOUT" }],
    ["an error without details", {}],
  ])("reports %s as unknown", async (_name, props) => {
    expect(await post(fail(props))).toBe("unknown");
  });
});
