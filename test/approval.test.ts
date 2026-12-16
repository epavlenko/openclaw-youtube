/**
 * Tests for the approval boundary in src/index.ts: no agent tool can post a
 * reply, and /yt approve posts exactly the text that was shown.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import type { AgentToolDef, CommandDef, OpenClawPluginApi } from "../src/types.js";

const { postReply, scanVideoForTasks, markReplied, saveState } = vi.hoisted(() => ({
  postReply: vi.fn(),
  scanVideoForTasks: vi.fn(),
  markReplied: vi.fn(),
  saveState: vi.fn(),
}));

vi.mock("../src/youtube.js", async (original) => ({
  ...(await original<typeof import("../src/youtube.js")>()),
  postReply,
  scanVideoForTasks,
  getVideoInfo: vi.fn(async (_yt: unknown, id: string) => ({ id, title: "Video", description: "" })),
  getChannelVideos: vi.fn(async () => [{ id: "v1", title: "Video", description: "" }]),
}));
vi.mock("../src/auth.js", async (original) => ({
  ...(await original<typeof import("../src/auth.js")>()),
  getYouTubeService: vi.fn(async () => ({})),
  getAuthenticatedChannelId: vi.fn(async () => "UCours"),
}));
vi.mock("../src/state.js", async (original) => ({
  ...(await original<typeof import("../src/state.js")>()),
  loadState: vi.fn(async () => new Set<string>()),
  markReplied,
  saveState,
}));

import register from "../src/index.js";

function load(config: Record<string, unknown> = {}) {
  const tools = new Map<string, AgentToolDef>();
  let command!: CommandDef;
  const log = () => {};
  register({
    logger: { info: log, warn: log, error: log, debug: log },
    config: {
      plugins: {
        entries: {
          "openclaw-youtube": {
            config: { channelId: "UCours", oauthCredentialsPath: "/unused", ...config },
          },
        },
      },
    },
    registerTool: (tool) => void tools.set(tool.name, tool),
    registerCommand: (cmd) => void (command = cmd),
    registerService: () => {},
    runtime: { llm: { generate: async () => ({ text: "Thank you!" }) } },
  } as OpenClawPluginApi);

  return {
    tools,
    command,
    comments: async (params: Record<string, unknown>) =>
      JSON.parse((await tools.get("youtube_comments")!.execute("t", params)).content[0].text),
    yt: async (args: string) => (await command.handler({ args })).text,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  postReply.mockResolvedValue("posted");
  markReplied.mockResolvedValue(undefined);
  scanVideoForTasks.mockImplementation(async (_yt: unknown, video: unknown) => [
    {
      video,
      comment: { id: "c1", text: "Great set!", author: "Fan", published: "2026-01-01T00:00:00Z", replyCount: 0 },
      thread: [],
    },
  ]);
});

describe("agent tools", () => {
  it("queue a reply without posting it", async () => {
    const { comments } = load();
    const result = await comments({ action: "reply", commentId: "c1", text: "Thanks!" });
    expect(result.status).toBe("awaiting_approval");
    expect(result.text).toBe("Thanks!\n\n(AI-assisted reply)");
    expect(postReply).not.toHaveBeenCalled();
  });

  it.each(["interactive", "dry-run"])("review comments in %s mode without posting", async (mode) => {
    const { comments } = load();
    const result = await comments({ action: "review", mode });
    expect(result.items[0]).toMatchObject({ proposedReply: "Thank you!", status: "pending" });
    expect(postReply).not.toHaveBeenCalled();
  });

  it("reject the automatic mode", async () => {
    const { comments } = load();
    await expect(comments({ action: "review", mode: "auto" })).rejects.toThrow(/Unknown review mode/);
    expect(postReply).not.toHaveBeenCalled();
  });

  it("have no approve action", async () => {
    const { tools, comments } = load();
    const { draftId } = await comments({ action: "reply", commentId: "c1", text: "Thanks!" });
    await expect(comments({ action: "approve", draftId })).rejects.toThrow(/Unknown comments action/);
    expect([...tools.keys()]).toEqual(["youtube_comments", "youtube_channel", "youtube_auth"]);
    expect(postReply).not.toHaveBeenCalled();
  });
});

describe("/yt approve", () => {
  it("requires an authorized sender", () => {
    expect(load().command.requireAuth).toBe(true);
  });

  it("posts exactly the text that was shown, once", async () => {
    const { comments, yt } = load();
    const { draftId, text } = await comments({ action: "reply", commentId: "c1", text: "Thanks!" });
    expect(await yt("drafts")).toContain(text);
    expect(await yt(`approve ${draftId}`)).toBe(`${draftId}: posted`);
    expect(await yt(`approve ${draftId}`)).toBe(`${draftId}: no such draft`);
    expect(postReply).toHaveBeenCalledTimes(1);
    expect(postReply.mock.calls[0].slice(1, 3)).toEqual(["c1", text]);
  });

  it("keeps the draft when YouTube rejects it", async () => {
    const { comments, yt } = load();
    const { draftId } = await comments({ action: "reply", commentId: "c1", text: "Thanks!" });
    postReply.mockResolvedValueOnce("rejected");
    expect(await yt(`approve ${draftId}`)).toContain("draft is kept");
    expect(await yt(`approve ${draftId}`)).toBe(`${draftId}: posted`);
  });

  it("does not offer a draft again when it is unknown whether it was posted", async () => {
    const { comments, yt } = load();
    const { draftId, text } = await comments({ action: "reply", commentId: "c1", text: "Thanks!" });
    postReply.mockResolvedValueOnce("unknown");
    const answer = await yt(`approve ${draftId}`);
    expect(answer).toContain("may already be public");
    expect(answer).toContain(text);
    expect(await yt(`approve ${draftId}`)).toBe(`${draftId}: no such draft`);
    expect(postReply).toHaveBeenCalledTimes(1);
  });

  it("does not offer a posted draft again when saving the state fails", async () => {
    const { comments, yt } = load();
    const { draftId } = await comments({ action: "reply", commentId: "c1", text: "Thanks!" });
    markReplied.mockRejectedValueOnce(new Error("disk full"));
    expect(await yt(`approve ${draftId}`)).toContain("posted, but saving the state failed");
    expect(await yt("drafts")).toBe("No drafts awaiting approval.");
  });

  it("does not post a discarded draft", async () => {
    const { comments, yt } = load();
    const { draftId } = await comments({ action: "reply", commentId: "c1", text: "Thanks!" });
    expect(await yt(`discard ${draftId}`)).toBe(`${draftId}: discarded`);
    expect(await yt(`approve ${draftId}`)).toBe(`${draftId}: no such draft`);
    expect(postReply).not.toHaveBeenCalled();
  });

  it("posts without the disclosure when it is turned off", async () => {
    const { comments, yt } = load({ aiDisclosure: "" });
    const { draftId } = await comments({ action: "reply", commentId: "c1", text: "Thanks!" });
    await yt(`approve ${draftId}`);
    expect(postReply.mock.calls[0][2]).toBe("Thanks!");
  });
});
