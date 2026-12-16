/**
 * OpenClaw YouTube Comments Plugin — entry point.
 *
 * Registers:
 *   - 3 agent tools: youtube_comments, youtube_channel, youtube_auth
 *   - /yt slash command
 *   - Background polling service
 *
 * Agent tools never post a reply. `reply` queues a draft, and only the
 * /yt approve command, sent by a person, publishes it (see drafts.ts).
 */

import type { youtube_v3 } from "googleapis";
import type {
  OpenClawPluginApi,
  PluginConfig,
  ScanItem,
  ScanResult,
  ScanMode,
  Video,
  Comment,
  ThreadReply,
  ToolResult,
  CommentsAction,
  ChannelAction,
  ModerationStatus,
  CommentListResult,
  CommentDetail,
  ChannelInfo,
  DeleteResult,
  ModerateResult,
} from "./types.js";
import { resolveConfig } from "./types.js";
import { getYouTubeService, getAuthenticatedChannelId, AuthRequiredError, completeOAuth } from "./auth.js";
import {
  getChannelVideos,
  getVideoInfo,
  scanVideoForTasks,
  postReply,
  listComments,
  getComment,
  deleteComment,
  setModerationStatus,
  getChannelInfo,
} from "./youtube.js";
import type { PostOutcome } from "./youtube.js";
import { loadState, saveState, markReplied } from "./state.js";
import { loadIdentity, listIdentities, buildNewCommentPrompt, buildThreadReplyPrompt, formatThreadForPrompt, getReplyToAuthor } from "./identities.js";
import { generateReply, detectBackend } from "./reply-generator.js";
import { DraftQueue, withDisclosure } from "./drafts.js";
import { join } from "node:path";
import { homedir } from "node:os";

// ============================================================
// Plugin state (shared across tools within a session)
// ============================================================

let youtube: youtube_v3.Youtube | null = null;
let replyAsChannelId: string | null = null;
let repliedSet: Set<string> = new Set();
let pluginConfig: PluginConfig;
let pluginApi: OpenClawPluginApi;
let lastScanTime: string | null = null;
let drafts = new DraftQueue();

/** State file path — defaults to ~/.openclaw/data/openclaw-youtube/replied_comments.json */
function getStatePath(): string {
  return join(homedir(), ".openclaw", "data", "openclaw-youtube", "replied_comments.json");
}

/** Token path */
function getTokenPath(config: PluginConfig): string {
  return config.oauthTokenPath ?? join(homedir(), ".openclaw", "data", "openclaw-youtube", "token.json");
}

// ============================================================
// Initialization helper
// ============================================================

async function ensureInitialized(): Promise<void> {
  const log = pluginApi.logger;

  if (!pluginConfig.channelId) {
    throw new Error(
      "channelId is not configured. Set it in plugins.entries.openclaw-youtube.config.channelId",
    );
  }

  if (!youtube) {
    const credPath = pluginConfig.oauthCredentialsPath;
    if (!credPath) {
      throw new Error(
        "oauthCredentialsPath is not configured. Set it in plugins.entries.openclaw-youtube.config.oauthCredentialsPath",
      );
    }
    youtube = await getYouTubeService(credPath, getTokenPath(pluginConfig), log);
  }

  if (!replyAsChannelId) {
    replyAsChannelId = await getAuthenticatedChannelId(youtube);
    if (!replyAsChannelId) {
      throw new Error("Could not determine authenticated channel ID. Re-run OAuth setup.");
    }
    pluginApi.logger.info(`Authenticated as channel ${replyAsChannelId}`);
  }

  if (repliedSet.size === 0) {
    repliedSet = await loadState(getStatePath());
    pluginApi.logger.info(`Loaded ${repliedSet.size} previously replied comments`);
  }
}

// ============================================================
// Handler: review
// ============================================================

async function handleReview(params: Record<string, unknown>): Promise<ScanResult> {
  await ensureInitialized();
  const log = pluginApi.logger;

  const mode = (params.mode as ScanMode) ?? "interactive";
  if (mode !== "interactive" && mode !== "dry-run") {
    throw new Error(`Unknown review mode '${mode}': use "interactive" or "dry-run"`);
  }
  const identityName = (params.identity as string) ?? pluginConfig.channelIdentity;
  const limit = params.limit as number | undefined;
  const maxVideos = (params.maxVideos as number) ?? pluginConfig.maxRecentVideos;
  const maxComments = (params.maxComments as number) ?? pluginConfig.maxCommentsPerVideo;

  const videoId = params.videoId as string | undefined;

  log.info(`review: mode=${mode}, identity=${identityName}, limit=${limit ?? "none"}, videoId=${videoId ?? "all"}`);

  // Get videos to check
  let videos: Video[];
  if (videoId) {
    // Single video specified — use only this one
    videos = [await getVideoInfo(youtube!, videoId)];
  } else if (pluginConfig.videoIds && pluginConfig.videoIds.length > 0) {
    videos = await Promise.all(pluginConfig.videoIds.map((id) => getVideoInfo(youtube!, id)));
  } else {
    videos = await getChannelVideos(youtube!, pluginConfig.channelId, maxVideos, log);
  }

  // Load identity text once for the entire scan
  const identityText = await loadIdentity(identityName, pluginConfig.identitiesDir);
  const hasBackend = detectBackend(pluginConfig, pluginApi) !== null;

  if (videos.length === 0) {
    return { mode, identity: identityName, identityPrompt: identityText, found: 0, items: [] };
  }

  // Scan all videos for tasks
  const allTasks: { video: Video; comment: Comment; thread: ThreadReply[] }[] = [];
  for (const video of videos) {
    log.info(`Scanning: ${video.title} (${video.id})`);
    const tasks = await scanVideoForTasks(youtube!, video, {
      config: { ...pluginConfig, maxCommentsPerVideo: maxComments },
      replyAsChannelId: replyAsChannelId!,
      repliedSet,
    }, log);
    allTasks.push(...tasks);
  }

  // Apply limit
  const tasksToProcess = limit ? allTasks.slice(0, limit) : allTasks;

  // Generate replies for each task (only when a backend is available)
  const items: ScanItem[] = [];
  for (const task of tasksToProcess) {
    const isThread = task.thread.length > 0;

    // When no backend, skip plugin-side generation — agent will generate via identityPrompt
    let proposedReply: string | null = null;
    if (hasBackend) {
      proposedReply = await generateReply({
        comment: task.comment,
        video: task.video,
        thread: task.thread,
        identityName,
        config: pluginConfig,
        api: pluginApi,
        logger: log,
      });
    }

    // With a backend, null means the model chose to SKIP: remember it so we don't ask again
    const skipped = hasBackend && proposedReply === null;
    if (skipped) repliedSet.add(task.comment.id);

    items.push({
      commentId: task.comment.id,
      author: task.comment.author,
      text: task.comment.text,
      videoTitle: task.video.title,
      videoDescription: task.video.description,
      videoId: task.video.id,
      published: task.comment.published,
      isThread,
      thread: task.thread,
      proposedReply,
      status: skipped ? "skipped" : "pending",
    });
  }

  // Persist the skip markers added above
  await saveState(getStatePath(), repliedSet);

  lastScanTime = new Date().toISOString();

  return {
    mode,
    identity: identityName,
    identityPrompt: identityText,
    found: items.length,
    items,
  };
}

// ============================================================
// Handler: generate (regenerate AI reply)
// ============================================================

async function handleGenerate(params: Record<string, unknown>): Promise<{
  commentId: string;
  proposedReply: string | null;
  prompt: string | null;
  identity: string;
}> {
  await ensureInitialized();
  const log = pluginApi.logger;

  const commentId = params.commentId as string;
  const identityName = (params.identity as string) ?? pluginConfig.channelIdentity;

  if (!commentId) {
    throw new Error("commentId is required");
  }

  log.info(`generate: commentId=${commentId}, identity=${identityName}`);

  // Fetch the comment and its context for regeneration
  const threadResponse = await youtube!.comments.list({
    part: ["snippet"],
    id: [commentId],
  });

  const commentItem = threadResponse.data.items?.[0];
  if (!commentItem?.snippet) {
    throw new Error(`Comment ${commentId} not found`);
  }

  const parentId = commentItem.snippet.parentId ?? commentId;
  const isReplyToReply = !!commentItem.snippet.parentId;

  // Get the top-level comment
  let topLevelCommentId = parentId;
  let topLevelSnippet = commentItem.snippet;

  if (isReplyToReply) {
    const parentResponse = await youtube!.comments.list({
      part: ["snippet"],
      id: [parentId],
    });
    if (parentResponse.data.items?.[0]?.snippet) {
      topLevelSnippet = parentResponse.data.items[0].snippet;
      topLevelCommentId = parentId;
    }
  }

  // Get video info
  const videoId = topLevelSnippet.videoId ?? "";
  const videoInfo = await getVideoInfo(youtube!, videoId);

  // Build a Comment object
  const comment: Comment = {
    id: topLevelCommentId,
    text: (topLevelSnippet.textDisplay ?? "").trim(),
    author: topLevelSnippet.authorDisplayName ?? "Unknown",
    published: topLevelSnippet.publishedAt ?? "",
    replyCount: 0,
  };

  // Fetch thread context
  let thread: ThreadReply[] = [];
  try {
    const repliesResponse = await youtube!.comments.list({
      part: ["snippet"],
      parentId: topLevelCommentId,
      maxResults: 100,
      textFormat: "plainText",
    });

    const ourChannelIds = new Set(
      [replyAsChannelId!, pluginConfig.channelId].filter(Boolean),
    );

    for (const item of repliesResponse.data.items ?? []) {
      const s = item.snippet;
      if (!s) continue;
      const authorChannel =
        (s.authorChannelId as Record<string, string> | undefined)?.value ?? "";
      thread.push({
        author: s.authorDisplayName ?? "Unknown",
        text: (s.textDisplay ?? "").trim(),
        isOurs: ourChannelIds.has(authorChannel),
        published: s.publishedAt ?? "",
      });
    }
  } catch {
    // No thread — new comment
  }

  const hasBackend = detectBackend(pluginConfig, pluginApi) !== null;

  if (hasBackend) {
    const proposedReply = await generateReply({
      comment,
      video: videoInfo,
      thread,
      identityName,
      config: pluginConfig,
      api: pluginApi,
      logger: log,
    });

    return { commentId, proposedReply, prompt: null, identity: identityName };
  }

  // No backend — return the built prompt so the agent can generate itself
  const identityText = await loadIdentity(identityName, pluginConfig.identitiesDir);
  const isThread = thread.length > 0;
  let prompt: string;
  if (isThread) {
    const threadText = formatThreadForPrompt(comment, thread);
    const replyToAuthor = getReplyToAuthor(comment, thread);
    prompt = buildThreadReplyPrompt(identityText, videoInfo, threadText, replyToAuthor);
  } else {
    prompt = buildNewCommentPrompt(identityText, videoInfo, comment.text);
  }

  return { commentId, proposedReply: null, prompt, identity: identityName };
}

// ============================================================
// Handler: reply (queue a draft; nothing is posted here)
// ============================================================

function handleReply(params: Record<string, unknown>): {
  status: "awaiting_approval";
  draftId: string;
  commentId: string;
  text: string;
  message: string;
} {
  const commentId = params.commentId as string;
  const text = params.text as string;

  if (!commentId || !text?.trim()) {
    throw new Error("commentId and text are required");
  }

  const draft = drafts.add(commentId, withDisclosure(text, pluginConfig.aiDisclosure));
  pluginApi.logger.info(`reply: queued draft ${draft.id} for ${commentId}`);

  return {
    status: "awaiting_approval",
    draftId: draft.id,
    commentId,
    text: draft.text,
    message:
      `Nothing has been posted. Show the user this exact text and ask them ` +
      `to send "/yt approve ${draft.id}" to post it or "/yt discard ${draft.id}" to drop it.`,
  };
}

// ============================================================
// Approval (reached only from the /yt command, never from a tool)
// ============================================================

async function approveDraft(id: string): Promise<string> {
  const draft = drafts.take(id);
  if (!draft) return `${id}: no such draft`;

  let outcome: PostOutcome;
  try {
    await ensureInitialized();
    outcome = await postReply(youtube!, draft.commentId, draft.text, pluginApi.logger);
  } catch (err) {
    drafts.restore(draft);
    throw err;
  }

  if (outcome === "rejected") {
    drafts.restore(draft);
    return `${id}: YouTube rejected the reply, the draft is kept`;
  }
  if (outcome === "unknown") {
    // Not restored: approving it again could publish the reply twice
    return (
      `${id}: no confirmation from YouTube, the reply may already be public. ` +
      `Check the comment on YouTube before replying again. The text was:\n${draft.text}`
    );
  }

  // Already public: from here the draft must not return to the queue
  try {
    await markReplied(getStatePath(), repliedSet, draft.commentId);
  } catch (err) {
    return `${id}: posted, but saving the state failed: ${err}`;
  }
  return `${id}: posted`;
}

// ============================================================
// Handler: list (list comments for a video)
// ============================================================

async function handleCommentsList(params: Record<string, unknown>): Promise<CommentListResult> {
  await ensureInitialized();

  const videoId = params.videoId as string;
  if (!videoId) {
    throw new Error("videoId is required for list action");
  }

  return listComments(youtube!, videoId, {
    maxResults: params.limit as number | undefined,
    pageToken: params.pageToken as string | undefined,
    order: params.order as "time" | "relevance" | undefined,
    maxCommentAgeDays: params.maxCommentAgeDays as number | undefined,
    minCommentLength: params.minCommentLength as number | undefined,
    searchQuery: params.searchQuery as string | undefined,
  }, pluginApi.logger);
}

// ============================================================
// Handler: get (get single comment with thread)
// ============================================================

async function handleCommentsGet(params: Record<string, unknown>): Promise<{
  comment: CommentDetail;
  thread: ThreadReply[];
  videoTitle: string;
  videoDescription: string;
}> {
  await ensureInitialized();

  const commentId = params.commentId as string;
  if (!commentId) {
    throw new Error("commentId is required for get action");
  }

  return getComment(youtube!, commentId, replyAsChannelId!, pluginConfig.channelId, pluginApi.logger);
}

// ============================================================
// Handler: delete
// ============================================================

async function handleCommentsDelete(params: Record<string, unknown>): Promise<DeleteResult> {
  await ensureInitialized();

  const commentId = params.commentId as string;
  if (!commentId) {
    throw new Error("commentId is required for delete action");
  }

  const success = await deleteComment(youtube!, commentId, pluginApi.logger);
  return {
    commentId,
    success,
    message: success ? "Comment deleted" : "Failed to delete comment",
  };
}

// ============================================================
// Handler: moderate
// ============================================================

async function handleCommentsModerate(params: Record<string, unknown>): Promise<ModerateResult> {
  await ensureInitialized();

  const commentId = params.commentId as string;
  const moderationStatus = params.moderationStatus as ModerationStatus;
  const banAuthor = params.banAuthor as boolean | undefined;

  if (!commentId || !moderationStatus) {
    throw new Error("commentId and moderationStatus are required for moderate action");
  }

  const success = await setModerationStatus(
    youtube!, commentId, moderationStatus, banAuthor ?? false, pluginApi.logger,
  );

  return {
    commentId,
    moderationStatus,
    success,
    message: success
      ? `Comment moderation status set to ${moderationStatus}`
      : "Failed to moderate comment",
  };
}

// ============================================================
// Handler: channel status
// ============================================================

async function handleChannelStatus(): Promise<{
  channelId: string;
  channelIdentity: string;
  repliedTotal: number;
  draftsAwaitingApproval: number;
  lastScanTime: string | null;
  availableIdentities: string[];
  config: Record<string, unknown>;
}> {
  const identities = await listIdentities(pluginConfig.identitiesDir);

  return {
    channelId: pluginConfig.channelId,
    channelIdentity: pluginConfig.channelIdentity,
    repliedTotal: repliedSet.size,
    draftsAwaitingApproval: drafts.list().length,
    lastScanTime,
    availableIdentities: identities,
    config: {
      maxRecentVideos: pluginConfig.maxRecentVideos,
      maxCommentsPerVideo: pluginConfig.maxCommentsPerVideo,
      maxCommentAgeDays: pluginConfig.maxCommentAgeDays,
      minCommentLength: pluginConfig.minCommentLength,
      aiDisclosure: pluginConfig.aiDisclosure,
      pollIntervalMinutes: pluginConfig.pollIntervalMinutes,
      geminiBackend: !!pluginConfig.geminiApiKey,
    },
  };
}

// ============================================================
// Handler: channel info
// ============================================================

async function handleChannelInfo(): Promise<ChannelInfo> {
  await ensureInitialized();
  return getChannelInfo(youtube!, pluginConfig.channelId, pluginApi.logger);
}

// ============================================================
// Handler: channel videos (list recent videos)
// ============================================================

async function handleChannelVideos(params: Record<string, unknown>): Promise<{
  channelId: string;
  videos: { id: string; title: string; description: string; pendingComments: number }[];
}> {
  await ensureInitialized();
  const log = pluginApi.logger;
  const maxVideos = (params.maxVideos as number) ?? pluginConfig.maxRecentVideos;

  let allVideos: Video[];
  if (pluginConfig.videoIds && pluginConfig.videoIds.length > 0) {
    allVideos = await Promise.all(pluginConfig.videoIds.map((id) => getVideoInfo(youtube!, id)));
  } else {
    allVideos = await getChannelVideos(youtube!, pluginConfig.channelId, maxVideos, log);
  }

  // For each video, count pending (unanswered) comments
  const videosWithPending: { id: string; title: string; description: string; pendingComments: number }[] = [];
  for (const video of allVideos) {
    const tasks = await scanVideoForTasks(youtube!, video, {
      config: pluginConfig,
      replyAsChannelId: replyAsChannelId!,
      repliedSet,
    }, log);

    if (tasks.length > 0) {
      videosWithPending.push({
        id: video.id,
        title: video.title,
        description: video.description,
        pendingComments: tasks.length,
      });
    }
  }

  return { channelId: pluginConfig.channelId, videos: videosWithPending };
}

// ============================================================
// Action routers
// ============================================================

async function routeCommentsAction(params: Record<string, unknown>): Promise<ToolResult> {
  const action = params.action as CommentsAction;
  switch (action) {
    case "list":
      return toolResult(await handleCommentsList(params));
    case "get":
      return toolResult(await handleCommentsGet(params));
    case "reply":
      return toolResult(handleReply(params));
    case "delete":
      return toolResult(await handleCommentsDelete(params));
    case "moderate":
      return toolResult(await handleCommentsModerate(params));
    case "review":
      return toolResult(await handleReview(params));
    case "generate":
      return toolResult(await handleGenerate(params));
    default:
      throw new Error(`Unknown comments action: ${action}`);
  }
}

async function routeChannelAction(params: Record<string, unknown>): Promise<ToolResult> {
  const action = params.action as ChannelAction;
  switch (action) {
    case "status":
      return toolResult(await handleChannelStatus());
    case "info":
      return toolResult(await handleChannelInfo());
    case "videos":
      return toolResult(await handleChannelVideos(params));
    default:
      throw new Error(`Unknown channel action: ${action}`);
  }
}

// ============================================================
// /yt slash command
// ============================================================

async function handleYtCommand(ctx: { args?: string }): Promise<{ text: string }> {
  const args = (ctx.args ?? "").trim();

  if (args === "help") {
    return {
      text:
        `YouTube Comments Plugin\n` +
        `\n` +
        `Commands:\n` +
        `  /yt                              — channel status & config\n` +
        `  /yt reply [dry]                  — review comments and draft replies (shows video picker first)\n` +
        `  /yt drafts                       — replies awaiting your approval\n` +
        `  /yt approve <draftId> [...]      — post approved drafts\n` +
        `  /yt discard <draftId> [...]      — drop drafts\n` +
        `  /yt videos                       — list recent channel videos\n` +
        `  /yt list <videoId>               — list comments for a video\n` +
        `  /yt get <commentId>              — get comment with thread\n` +
        `  /yt delete <commentId>           — delete a comment\n` +
        `  /yt moderate <commentId> <status> — moderate (published|heldForReview|rejected)\n` +
        `  /yt info                         — channel info with stats\n` +
        `  /yt identities                   — list available personas\n` +
        `  /yt help                         — this message\n` +
        `\n` +
        `Options (for /yt reply):\n` +
        `  as <identity>    — use a specific persona (e.g. /yt reply as example)\n` +
        `  limit <N>        — process at most N comments (e.g. /yt reply limit 5)\n` +
        `\n` +
        `Examples:\n` +
        `  /yt reply as example limit 10\n` +
        `  /yt reply dry\n` +
        `  /yt approve 3fa91c\n` +
        `  /yt list dQw4w9WgXcQ\n` +
        `  /yt moderate UgxABC123 rejected`,
    };
  }

  // --- /yt drafts ---
  if (args === "drafts") {
    const pending = drafts.list();
    if (pending.length === 0) return { text: "No drafts awaiting approval." };
    return {
      text: pending.map((d) => `[${d.id}] reply to ${d.commentId}:\n${d.text}`).join("\n\n"),
    };
  }

  // --- /yt approve|discard <draftId> [...] ---
  const decision = args.match(/^(approve|discard)\b(.*)$/s);
  if (decision) {
    const [, verb, rest] = decision;
    const ids = rest.split(/[\s,]+/).filter(Boolean);
    if (ids.length === 0) {
      return { text: `Usage: /yt ${verb} <draftId> [...]. See /yt drafts.` };
    }
    const lines: string[] = [];
    try {
      for (const id of ids) {
        if (verb === "approve") {
          lines.push(await approveDraft(id));
        } else {
          lines.push(drafts.take(id) ? `${id}: discarded` : `${id}: no such draft`);
        }
      }
    } catch (err) {
      lines.push(
        err instanceof AuthRequiredError
          ? `YouTube authorization required, the draft is kept.\n${err.authUrl}`
          : `Error, the draft is kept: ${err}`,
      );
    }
    return { text: lines.join("\n") };
  }

  // Parse "as <identity>" and "limit <N>" options from args
  const identityMatch = args.match(/\bas\s+([\w-]+)/);
  const limitMatch = args.match(/\blimit\s+(\d+)/);
  const scanIdentity = identityMatch?.[1];
  const scanLimit = limitMatch ? parseInt(limitMatch[1], 10) : undefined;
  // Strip options to get the bare subcommand
  const subcommand = args.replace(/\bas\s+[\w-]+/, "").replace(/\blimit\s+\d+/, "").trim();

  // --- /yt reply [dry] ---
  if (subcommand === "reply" || subcommand === "reply dry") {
    const modeLabel = subcommand === "reply dry" ? "Preview (dry run)" : "Interactive review";
    const activeIdentity = scanIdentity ?? pluginConfig.channelIdentity;

    try {
      await ensureInitialized();
      const replyAccount = replyAsChannelId ?? "?";

      const { videos } = await handleChannelVideos({});
      const lines: string[] = [
        `${modeLabel}`,
        `Channel: ${pluginConfig.channelId}`,
        `Account: ${replyAccount}`,
        `Identity: ${activeIdentity}`,
        ``,
      ];

      if (videos.length === 0) {
        lines.push("No videos with unanswered comments.");
      } else {
        lines.push("Videos with unanswered comments:");
        videos.forEach((v, i) => {
          lines.push(`${i + 1}. ${v.title} — ${v.pendingComments} comments (${v.id})`);
        });
        lines.push("");
        lines.push('Pick a number or "all".');
      }

      return { text: lines.join("\n") };
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        return { text: `YouTube authorization required.\n${err.authUrl}\n\nOpen the link, sign in and paste the code here.` };
      }
      return { text: `Error: ${err}` };
    }
  }

  // --- /yt videos ---
  if (subcommand === "videos") {
    try {
      await ensureInitialized();
      const { videos } = await handleChannelVideos({});
      if (videos.length === 0) {
        return { text: "No videos with unanswered comments." };
      }
      const lines = ["Videos with unanswered comments:"];
      videos.forEach((v, i) => {
        lines.push(`${i + 1}. ${v.title} — ${v.pendingComments} comments (${v.id})`);
      });
      return { text: lines.join("\n") };
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        return { text: `YouTube authorization required.\n${err.authUrl}` };
      }
      return { text: `Error: ${err}` };
    }
  }

  // --- /yt list <videoId> ---
  if (subcommand.startsWith("list")) {
    const videoId = subcommand.replace("list", "").trim();
    if (!videoId) {
      return { text: "Usage: /yt list <videoId>" };
    }
    try {
      await ensureInitialized();
      const result = await handleCommentsList({ videoId });
      if (result.comments.length === 0) {
        return { text: `No comments on "${result.videoTitle}".` };
      }
      const lines = [`Comments on "${result.videoTitle}" (${result.comments.length}):`];
      for (const c of result.comments) {
        lines.push(`\n@${c.author} (${c.published}):`);
        lines.push(c.text);
        if (c.replyCount > 0) lines.push(`  [${c.replyCount} replies]`);
        lines.push(`  ID: ${c.id}`);
      }
      if (result.nextPageToken) {
        lines.push(`\nMore comments available (pageToken: ${result.nextPageToken})`);
      }
      return { text: lines.join("\n") };
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        return { text: `YouTube authorization required.\n${err.authUrl}` };
      }
      return { text: `Error: ${err}` };
    }
  }

  // --- /yt get <commentId> ---
  if (subcommand.startsWith("get")) {
    const commentId = subcommand.replace("get", "").trim();
    if (!commentId) {
      return { text: "Usage: /yt get <commentId>" };
    }
    try {
      await ensureInitialized();
      const result = await handleCommentsGet({ commentId });
      const lines = [
        `Video: ${result.videoTitle}`,
        `@${result.comment.author} (${result.comment.published}):`,
        result.comment.text,
        `Likes: ${result.comment.likeCount}, replies: ${result.comment.replyCount}`,
        `ID: ${result.comment.id}`,
      ];
      if (result.thread.length > 0) {
        lines.push(`\nThread (${result.thread.length} replies):`);
        for (const r of result.thread) {
          const marker = r.isOurs ? " (you)" : "";
          lines.push(`  @${r.author}${marker}: ${r.text}`);
        }
      }
      return { text: lines.join("\n") };
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        return { text: `YouTube authorization required.\n${err.authUrl}` };
      }
      return { text: `Error: ${err}` };
    }
  }

  // --- /yt delete <commentId> ---
  if (subcommand.startsWith("delete")) {
    const commentId = subcommand.replace("delete", "").trim();
    if (!commentId) {
      return { text: "Usage: /yt delete <commentId>" };
    }
    try {
      await ensureInitialized();
      const result = await handleCommentsDelete({ commentId });
      return { text: result.success ? `Comment ${commentId} deleted.` : `Could not delete comment ${commentId}.` };
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        return { text: `YouTube authorization required.\n${err.authUrl}` };
      }
      return { text: `Error: ${err}` };
    }
  }

  // --- /yt moderate <commentId> <status> ---
  if (subcommand.startsWith("moderate")) {
    const parts = subcommand.replace("moderate", "").trim().split(/\s+/);
    const commentId = parts[0];
    const status = parts[1];
    if (!commentId || !status) {
      return { text: "Usage: /yt moderate <commentId> <published|heldForReview|rejected>" };
    }
    try {
      await ensureInitialized();
      const result = await handleCommentsModerate({ commentId, moderationStatus: status });
      return { text: result.success ? `Comment ${commentId} status: ${result.moderationStatus}` : `Could not change the status of comment ${commentId}.` };
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        return { text: `YouTube authorization required.\n${err.authUrl}` };
      }
      return { text: `Error: ${err}` };
    }
  }

  // --- /yt info ---
  if (subcommand === "info") {
    try {
      await ensureInitialized();
      const info = await handleChannelInfo();
      return {
        text:
          `Channel: ${info.title}\n` +
          `ID: ${info.id}\n` +
          `Subscribers: ${info.subscriberCount}\n` +
          `Videos: ${info.videoCount}\n` +
          `Views: ${info.viewCount}`,
      };
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        return { text: `YouTube authorization required.\n${err.authUrl}` };
      }
      return { text: `Error: ${err}` };
    }
  }

  // --- /yt identities ---
  if (subcommand === "identities" || subcommand === "ids") {
    const ids = await listIdentities(pluginConfig.identitiesDir);
    return {
      text:
        `Available identities: ${ids.join(", ") || "(none)"}\n` +
        `Channel identity: ${pluginConfig.channelIdentity}`,
    };
  }

  // Default: status (bare /yt, /yt status, or unknown subcommand)
  const status = await handleChannelStatus();
  return {
    text:
      `YouTube Comments Plugin\n` +
      `Channel: ${status.channelId}\n` +
      `Replied total: ${status.repliedTotal}\n` +
      `Drafts awaiting approval: ${status.draftsAwaitingApproval}\n` +
      `Last scan: ${status.lastScanTime ?? "never"}\n` +
      `Identity: ${status.channelIdentity}\n` +
      `Available: ${status.availableIdentities.join(", ")}`,
  };
}

// ============================================================
// Background service
// ============================================================

let pollTimer: ReturnType<typeof setInterval> | null = null;

function startPollingService(): void {
  const intervalMs = pluginConfig.pollIntervalMinutes * 60 * 1000;
  if (intervalMs <= 0) {
    pluginApi.logger.info("Background polling disabled (pollIntervalMinutes = 0)");
    return;
  }

  pluginApi.logger.info(
    `Starting background polling service (every ${pluginConfig.pollIntervalMinutes} min)`,
  );

  pollTimer = setInterval(async () => {
    try {
      pluginApi.logger.info("Background poll: checking for new comments...");
      await ensureInitialized();

      // Quick dry-run scan
      const result = await handleReview({ mode: "dry-run", limit: 50 });
      const pendingCount = result.items.filter((i) => i.status === "pending").length;

      if (pendingCount > 0) {
        pluginApi.logger.info(`Background poll: found ${pendingCount} new comments`);
      } else {
        pluginApi.logger.debug("Background poll: no new comments");
      }
    } catch (err) {
      pluginApi.logger.error(`Background poll error: ${err}`);
    }
  }, intervalMs);
}

function stopPollingService(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
    pluginApi.logger.info("Background polling service stopped");
  }
}

// ============================================================
// Plugin registration
// ============================================================

export default function register(api: OpenClawPluginApi): void {
  pluginApi = api;

  // api.config is the FULL OpenClaw gateway config.
  // Our plugin config lives at plugins.entries.openclaw-youtube.config
  const fullConfig = api.config as Record<string, unknown>;
  const pluginsSection = (fullConfig.plugins ?? {}) as Record<string, unknown>;
  const entriesSection = (pluginsSection.entries ?? {}) as Record<string, unknown>;
  const ourEntry = (entriesSection["openclaw-youtube"] ?? {}) as Record<string, unknown>;
  const ourConfig = (ourEntry.config ?? {}) as Record<string, unknown>;

  pluginConfig = resolveConfig(ourConfig);
  drafts = new DraftQueue();

  api.logger.info("YouTube Comments plugin loading...");

  // --- Tool: youtube_comments ---
  api.registerTool({
    name: "youtube_comments",
    description:
      "YouTube comment management. Actions: " +
      "list (list comments for a video), " +
      "get (get comment by ID with thread), " +
      "reply (queue a reply draft; a person posts it with /yt approve), " +
      "delete (delete comment), " +
      "moderate (set moderation status), " +
      "review (find unanswered comments and draft replies), " +
      "generate (regenerate AI reply for a comment).",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "get", "reply", "delete", "moderate", "review", "generate"],
          description: "The action to perform",
        },
        // --- list params ---
        videoId: {
          type: "string",
          description: "Video ID (required for 'list'; optional for 'review' — limits review to a single video)",
        },
        pageToken: {
          type: "string",
          description: "Pagination token for 'list'",
        },
        order: {
          type: "string",
          enum: ["time", "relevance"],
          description: "Sort order for 'list' (default: time)",
        },
        searchQuery: {
          type: "string",
          description: "Text search within comments for 'list'",
        },
        maxCommentAgeDays: {
          type: "number",
          description: "Filter: max comment age in days for 'list'",
        },
        minCommentLength: {
          type: "number",
          description: "Filter: min comment length for 'list'",
        },
        // --- get/reply/delete/moderate/generate params ---
        commentId: {
          type: "string",
          description: "Comment ID (required for get, reply, delete, moderate, generate)",
        },
        // --- reply params ---
        text: {
          type: "string",
          description: "Reply text (required for 'reply')",
        },
        // --- moderate params ---
        moderationStatus: {
          type: "string",
          enum: ["published", "heldForReview", "rejected"],
          description: "Moderation status (required for 'moderate')",
        },
        banAuthor: {
          type: "boolean",
          description: "Ban the comment author (optional for 'moderate', default false)",
        },
        // --- review params ---
        mode: {
          type: "string",
          enum: ["dry-run", "interactive"],
          default: "interactive",
          description: "Operating mode for 'review'",
        },
        identity: {
          type: "string",
          description: "Identity/persona name for 'review' and 'generate'",
        },
        limit: {
          type: "number",
          description: "Max comments to process for 'review' and 'list'",
        },
        maxVideos: {
          type: "number",
          description: "Max recent videos for 'review'",
        },
        maxComments: {
          type: "number",
          description: "Max comments per video for 'review'",
        },
      },
      required: ["action"],
    },
    async execute(_id, params) {
      return withAuthHandling(() => routeCommentsAction(params));
    },
  });

  // --- Tool: youtube_channel ---
  api.registerTool({
    name: "youtube_channel",
    description:
      "YouTube channel operations. Actions: " +
      "status (plugin status, config, identities), " +
      "info (channel info with subscriber/video/view stats), " +
      "videos (list recent channel videos).",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "info", "videos"],
          description: "The action to perform",
        },
        maxVideos: {
          type: "number",
          description: "Max videos to return for 'videos' action (default: from config)",
        },
      },
      required: ["action"],
    },
    async execute(_id, params) {
      return withAuthHandling(() => routeChannelAction(params));
    },
  });

  // --- Tool: youtube_auth ---
  api.registerTool({
    name: "youtube_auth",
    description:
      "Complete YouTube OAuth authorization. " +
      "Use when the user pastes an authorization code after clicking the auth link. " +
      "The code is shown by Google after the user grants access.",
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "The authorization code from Google (pasted by the user after granting access)",
        },
      },
      required: ["code"],
    },
    async execute(_id, params) {
      const result = await handleYoutubeAuth(params);
      return toolResult(result);
    },
  });

  // --- Slash command: /yt ---
  api.registerCommand({
    name: "yt",
    description: "YouTube comments — reply, list, moderate, info. Try /yt help",
    acceptsArgs: true,
    requireAuth: true,
    handler: handleYtCommand,
  });

  // --- Background service ---
  api.registerService({
    id: "openclaw-youtube-poll",
    start: startPollingService,
    stop: stopPollingService,
  });

  api.logger.info(
    `YouTube Comments plugin loaded. Channel: ${pluginConfig.channelId}, identity: ${pluginConfig.channelIdentity}`,
  );
}

// ============================================================
// Auth handler (kept separate — special tool)
// ============================================================

async function handleYoutubeAuth(params: Record<string, unknown>): Promise<{
  success: boolean;
  message: string;
}> {
  const log = pluginApi.logger;
  const code = (params.code as string ?? "").trim();

  if (!code) {
    throw new Error("Authorization code is required");
  }

  const credPath = pluginConfig.oauthCredentialsPath;
  if (!credPath) {
    throw new Error("oauthCredentialsPath is not configured");
  }

  try {
    youtube = await completeOAuth(credPath, getTokenPath(pluginConfig), code, log);
    replyAsChannelId = await getAuthenticatedChannelId(youtube);
    repliedSet = await loadState(getStatePath());

    return {
      success: true,
      message: `Authorized successfully! Channel: ${replyAsChannelId ?? "unknown"}. You can now manage comments.`,
    };
  } catch (err) {
    return {
      success: false,
      message: `Authorization failed: ${err}. Please try again.`,
    };
  }
}

// ============================================================
// Utility
// ============================================================

/**
 * Wrap a tool handler to catch AuthRequiredError and return
 * the auth URL as a friendly message instead of an error.
 */
async function withAuthHandling(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AuthRequiredError) {
      // Reset cached client so next call triggers fresh initialization
      youtube = null;
      replyAsChannelId = null;
      return toolResult({
        authRequired: true,
        message: err.message,
        authUrl: err.authUrl,
      });
    }
    throw err;
  }
}

/** Wrap any JSON-serializable value into MCP-style tool result */
function toolResult(data: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}
