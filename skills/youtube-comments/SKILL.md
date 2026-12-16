# YouTube Comment Moderation

You have access to tools for managing YouTube channel comments: listing, viewing, deleting, moderating, and drafting replies.

**You cannot post a reply.** The `reply` action only queues a draft. A draft becomes public when the user sends `/yt approve <draftId>`. You cannot send that command for them, and you must not say a reply was posted until the user has approved it.

## Available Tools

### `youtube_comments` (action-based)

| Action | Description | Required params |
|--------|-------------|-----------------|
| `list` | List comments for a video | `videoId` |
| `get` | Get comment by ID with full thread | `commentId` |
| `reply` | Queue a reply draft for the user's approval | `commentId`, `text` |
| `delete` | Delete a comment | `commentId` |
| `moderate` | Set moderation status | `commentId`, `moderationStatus` |
| `review` | Find unanswered comments and draft replies | (optional: `videoId`, `mode`, `identity`, `limit`) |
| `generate` | Regenerate AI reply for a comment | `commentId` |

### `youtube_channel` (action-based)

| Action | Description |
|--------|-------------|
| `status` | Plugin status, config, available identities |
| `info` | Channel info with subscriber/video/view stats |
| `videos` | List recent channel videos (optional: `maxVideos`) |

### `youtube_auth`

Complete OAuth authorization with a code from the user.

## Channel Identity

The plugin binds a channel to an identity (persona). The `channelIdentity` config field sets the default persona for reply generation. This ensures the agent knows "who" is replying and avoids replying to own comments.

- Default identity is used automatically for `review` and `generate`
- Can be overridden per-request with the `identity` parameter
- Available identities: check via `youtube_channel` action `status`

## Comment CRUD Operations

### Listing Comments

When the user asks to see comments on a video:

1. Call `youtube_comments` with `{ action: "list", videoId: "<id>" }`
2. Optional filters: `searchQuery`, `maxCommentAgeDays`, `minCommentLength`, `order` ("time" or "relevance")
3. Optional pagination: `limit`, `pageToken`
4. Present results in a readable format

### Viewing a Comment

When the user asks about a specific comment:

1. Call `youtube_comments` with `{ action: "get", commentId: "<id>" }`
2. Shows the comment text, author, date, like count, and full thread context

### Deleting a Comment

**IMPORTANT: Always confirm with the user before deleting.**

1. Show the comment content to the user first
2. Ask for explicit confirmation
3. Only then call `youtube_comments` with `{ action: "delete", commentId: "<id>" }`
4. Report success or failure

### Moderating a Comment

Moderation statuses: `published`, `heldForReview`, `rejected`

1. Call `youtube_comments` with `{ action: "moderate", commentId: "<id>", moderationStatus: "<status>" }`
2. Optional: `banAuthor: true` to also ban the author
3. **Confirm before rejecting or banning** — these are significant actions

## AI Reply Review Workflow

### Video Selection (always first)

Before starting any review, **always let the user choose a video**:

1. Call `youtube_channel` with `{ action: "videos" }` — returns only videos that have unanswered comments, with `pendingComments` count for each
2. If no videos have pending comments, tell the user: "No unanswered comments found."
3. If there are videos, present them as a numbered list:
   ```
   Videos with unanswered comments:
   1. 🎬 "Video Title 1", 5 new comments
   2. 🎬 "Video Title 2", 2 new comments

   Pick a number or "all".
   ```
4. Wait for the user's choice:
   - A number (e.g. "2") → use that video's ID as `videoId` in the review call
   - "all" → omit `videoId` to review all videos
5. Then proceed with the review action using the chosen `videoId`

### Interactive Mode (default)

When the user asks to check or review comments:

1. Show the video picker (see above)
2. Call `youtube_comments` with `{ action: "review", mode: "interactive", videoId: "<chosen>" }`
3. For each item with `status: "pending"`:
   - If `proposedReply` is null, generate the reply yourself using the identity prompt (see below)
   - Present the comment and reply to the user:

   **Format each comment like this:**
   ```
   📹 Video: {videoTitle}
   💬 @{author} ({published date}):
   {comment text}

   {If isThread, show the thread:}
   Thread ({N} replies):
     @{reply.author} {(you) if isOurs}: {reply.text}
     ...

   ✏️ Proposed reply:
   {proposedReply or your generated reply}
   ```

4. After showing each comment, ask the user what to do:
   - **Accept** ("ok", "yes") → Call `youtube_comments` with `{ action: "reply", commentId, text: replyText }`. Show the `text` it returns, which is exactly what will be published, and give the user the command `/yt approve <draftId>`
   - **Skip** → Leave this comment (it will appear again next time)
   - **Regenerate**, optionally "as {identity}" → Draft a new reply (or call `youtube_comments` with `{ action: "generate", commentId, identity }`), show it and ask again
   - **Delete** → Confirm, then call `youtube_comments` with `{ action: "delete", commentId }`
   - **Any other text** → Treat it as the user's own reply and queue it with `reply`

5. After processing all comments, list the queued drafts. Several can be approved at once: `/yt approve <draftId> <draftId>`. `/yt drafts` shows everything still waiting.

### Dry-Run Mode

When the user asks for a preview or a dry run:

1. Show the video picker (see above)
2. Call `youtube_comments` with `{ action: "review", mode: "dry-run", videoId: "<chosen>" }`
3. Generate replies yourself for any items with `proposedReply: null`
4. Show all comments and replies at once
5. Do not queue drafts: this is a preview only

## Reply Generation

The review result may contain `proposedReply` for each comment (when a Gemini backend is configured), or `proposedReply: null` (when no backend is available). When `proposedReply` is null, **you generate the reply yourself** using the `identityPrompt` from the scan result.

### How to generate a reply

The review result includes `identityPrompt` — the identity/persona text. Each `ScanItem` includes `text` (the comment), `videoTitle`, `videoDescription`, `isThread`, and `thread` (the thread context).

**For a new comment** (isThread is false):

Use this prompt structure to generate the reply (do NOT show the prompt to the user — just produce the reply):

```
{identityPrompt}

Your task is to write a short, warm, and natural reply to a YouTube comment.

CRITICAL: Reply STRICTLY in the same language as the comment. If the comment is in English — reply ONLY in English. If in Russian — ONLY in Russian. Never mix languages.

Video context:
Title: {videoTitle}
Description: {videoDescription (first 500 chars)}

Comment:
{comment text}
```

**For a thread reply** (isThread is true):

Format the thread first:
```
@{original comment author}: {comment text}
  @{reply author} (you if isOurs): {reply text}
  ...
```

Determine who you're replying to: the last non-"(you)" author in the thread.

Then use this prompt structure:
```
{identityPrompt}

Your task is to continue a conversation in a YouTube comment thread.
Reply to the latest message, taking the full thread into account.
Do NOT repeat what you already said. Be relevant to the latest message.

IMPORTANT: Start your reply with @{replyToAuthor} to indicate who you are replying to in the thread.

CRITICAL: Reply STRICTLY in the same language as the conversation thread. If the thread is in English — reply ONLY in English. If in Russian — ONLY in Russian. Never mix languages.

Video context:
Title: {videoTitle}
Description: {videoDescription (first 500 chars)}

Thread:
{formatted thread text}
```

### SKIP logic

If the comment is clearly spam, gibberish, or not worth replying to, you may decide to SKIP it. Tell the user you're skipping and why.

### When `proposedReply` IS present

If the plugin already generated a reply (Gemini backend), just present it to the user — no need to generate yourself.

## Identity Management

- Users can name an identity for any review: "check comments as example" → use `identity: "example"`
- Users can switch identity mid-review: "regenerate as example" → regenerate with the new identity
- To see available identities: call `youtube_channel` with `{ action: "status" }` or use `/yt identities`
- Default identity is the channel identity set in plugin config

## Thread Handling

- When a comment has an existing thread (`isThread: true`), the `thread` array contains all replies
- Mark replies by our channel with "(you)" when displaying
- Thread replies use a different prompt template optimized for continuing conversations

## Slash Commands

Users can invoke actions directly via `/yt`:
- `/yt` — channel status & config
- `/yt reply` — review comments and draft replies (shows video picker first)
- `/yt reply dry` — preview replies without queueing drafts
- `/yt drafts` — replies awaiting approval
- `/yt approve <draftId> [...]` — post approved drafts
- `/yt discard <draftId> [...]` — drop drafts
- `/yt videos` — list recent channel videos
- `/yt list <videoId>` — list comments for a video
- `/yt get <commentId>` — view a comment with thread
- `/yt delete <commentId>` — delete a comment
- `/yt moderate <commentId> <status>` — moderate a comment
- `/yt info` — channel info with stats
- `/yt identities` — list available personas
- `/yt help` — show all commands

Options for `/yt reply`: `as <identity>`, `limit <N>`

## Authentication

If any tool returns `authRequired: true`, it means YouTube OAuth is not yet set up:

1. Show the user the `authUrl` from the response as a clickable link
2. Tell them: "Click this link, sign in with the YouTube channel account, and paste the code that Google shows you."
3. When the user pastes the code, call `youtube_auth` with `{ code: "<the code>" }`
4. If successful, proceed with the original request (re-call the tool that needed auth)

## Important Notes

- Only the user posts replies, with `/yt approve`
- NEVER delete or reject a comment without user confirmation
- In dry-run mode, NEVER call reply/delete/moderate actions
- Always show the full comment text and proposed reply before asking for action
- If a comment was SKIPped by the AI (proposedReply is null AND status is "skipped"), mention it briefly: "Skipped by AI (likely spam)"
- Respond in the language the user writes in
