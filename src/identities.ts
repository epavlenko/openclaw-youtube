/**
 * Identity loader and prompt templates.
 *
 * An identity is a text file: optional metadata above a '---' line, prompt text
 * below. Personal identities belong in a directory outside the repository, set
 * with the `identitiesDir` config option.
 */

import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename, extname } from "node:path";
import type { Comment, ThreadReply, Video } from "./types.js";

// ============================================================
// Prompt templates
// ============================================================

/**
 * Prompt for new comments (no existing thread).
 */
export const PROMPT_NEW_COMMENT = `{identity}

Your task is to write a short, warm, and natural reply to a YouTube comment.

CRITICAL: Reply STRICTLY in the same language as the comment. If the comment is in English — reply ONLY in English. If in Russian — ONLY in Russian. Never mix languages.

Video context:
Title: {video_title}
Description: {video_description}

Comment:
{comment_text}

Reply:`;

/**
 * Prompt for continuing a thread (replies already exist).
 */
export const PROMPT_THREAD_REPLY = `{identity}

Your task is to continue a conversation in a YouTube comment thread.
Reply to the latest message, taking the full thread into account.
Do NOT repeat what you already said. Be relevant to the latest message.

IMPORTANT: Start your reply with @{reply_to_author} to indicate who you are replying to in the thread.

CRITICAL: Reply STRICTLY in the same language as the conversation thread. If the thread is in English — reply ONLY in English. If in Russian — ONLY in Russian. Never mix languages.

Video context:
Title: {video_title}
Description: {video_description}

Thread:
{thread_text}

Your reply to {reply_to_author}:`;

// ============================================================
// Identity loading
// ============================================================

/** Directory with identity files: the configured one, or the bundled identities/. */
export function resolveIdentitiesDir(configured?: string): string {
  if (configured) {
    return configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  }
  // This file runs from src/ or dist/; identities/ is next to both
  return join(new URL(".", import.meta.url).pathname, "..", "identities");
}

/** Load the prompt text of identities/<name>.txt (the part after '---'). */
export async function loadIdentity(name: string, identitiesDir?: string): Promise<string> {
  // The name can come from an agent, so it must not be able to leave the directory
  if (!/^[\w-]+$/.test(name)) {
    throw new Error(`Invalid identity name '${name}': use letters, digits, '_' and '-'`);
  }

  const dir = resolveIdentitiesDir(identitiesDir);
  const filePath = join(dir, `${name}.txt`);

  if (!existsSync(filePath)) {
    const available = await listIdentities(identitiesDir);
    throw new Error(
      `Identity '${name}' not found at ${filePath}\n` +
        `Available identities: ${available.join(", ") || "(none)"}`,
    );
  }

  let text = await readFile(filePath, "utf-8");
  if (text.includes("\n---\n")) {
    text = text.split("\n---\n")[1];
  }

  return text.trim();
}

/** List available identity names (without the .txt extension). */
export async function listIdentities(identitiesDir?: string): Promise<string[]> {
  const dir = resolveIdentitiesDir(identitiesDir);
  if (!existsSync(dir)) {
    return [];
  }

  const files = await readdir(dir);
  return files
    .filter((f) => extname(f) === ".txt")
    .map((f) => basename(f, ".txt"))
    .sort();
}

// ============================================================
// Prompt building
// ============================================================

/**
 * Build the prompt for a new comment (no thread).
 */
export function buildNewCommentPrompt(
  identity: string,
  video: Video,
  commentText: string,
): string {
  return PROMPT_NEW_COMMENT
    .replace("{identity}", identity)
    .replace("{video_title}", video.title)
    .replace("{video_description}", video.description.slice(0, 500))
    .replace("{comment_text}", commentText);
}

/**
 * Build the prompt for a thread reply.
 *
 * @param replyToAuthor — display name of the last non-our commenter in the thread
 */
export function buildThreadReplyPrompt(
  identity: string,
  video: Video,
  threadText: string,
  replyToAuthor: string = "user",
): string {
  return PROMPT_THREAD_REPLY
    .replace("{identity}", identity)
    .replace("{video_title}", video.title)
    .replace("{video_description}", video.description.slice(0, 500))
    .replace("{thread_text}", threadText)
    .replace(/\{reply_to_author\}/g, replyToAuthor);
}

/**
 * Get the display name of the last person we should reply to in a thread.
 * Finds the last non-our reply; falls back to the original comment author.
 */
export function getReplyToAuthor(comment: Comment, thread: ThreadReply[]): string {
  for (let i = thread.length - 1; i >= 0; i--) {
    if (!thread[i].isOurs) {
      return thread[i].author;
    }
  }
  return comment.author;
}

/**
 * Format a comment + its reply thread as readable text for the prompt.
 */
export function formatThreadForPrompt(
  comment: Comment,
  thread: ThreadReply[],
): string {
  const lines: string[] = [`@${comment.author}: ${comment.text}`];
  for (const reply of thread) {
    const marker = reply.isOurs ? " (you)" : "";
    lines.push(`  @${reply.author}${marker}: ${reply.text}`);
  }
  return lines.join("\n");
}
