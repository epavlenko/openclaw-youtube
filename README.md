# OpenClaw YouTube Comments

An [OpenClaw](https://openclaw.ai/) plugin for YouTube channel comments. AI finds the unanswered comments and drafts replies. A person decides what gets posted.

## Human approval

The agent has no tool that posts a reply:

1. The agent drafts a reply and queues it with the `reply` action. Nothing is sent to YouTube.
2. You see the exact text that would be published, AI disclosure included.
3. You send `/yt approve <draftId>`, and only then is the reply posted. `/yt discard <draftId>` drops it.

The slash command is not exposed to the agent as a tool, so the boundary does not depend on the prompt being followed. [`test/approval.test.ts`](test/approval.test.ts) checks it. There is no automatic posting mode.

Every reply ends with a disclosure, `(AI-assisted reply)` by default. Change the text with `aiDisclosure`, or set it to an empty string to turn it off.

## Features

- **Review**: go through unanswered comments one by one and edit, regenerate, skip or queue each reply
- **Dry run**: preview the replies without queueing anything
- **Threads**: replies take the whole comment thread into account
- **Moderation**: list, view, delete, hold or reject comments
- **Identities**: describe the tone and the rules for replies in a text file
- **Two AI backends**: the model connected to OpenClaw, or the Gemini API directly
- **Background polling**: periodic checks for new comments, written to the log

## Installation

```bash
git clone https://github.com/epavlenko/openclaw-youtube.git
cd openclaw-youtube
npm install
openclaw plugins install --link .
```

Then configure the plugin in `openclaw.json`:

```json
{
  "plugins": {
    "entries": {
      "openclaw-youtube": {
        "enabled": true,
        "config": {
          "channelId": "UCxxxxxxxxxxxxxxxx",
          "oauthCredentialsPath": "/path/to/client_secret.json",
          "identitiesDir": "~/.openclaw/youtube-identities",
          "channelIdentity": "my-channel"
        }
      }
    }
  }
}
```

### YouTube access

1. Create a project in [Google Cloud Console](https://console.cloud.google.com/) and enable the **YouTube Data API v3**
2. Create OAuth 2.0 credentials of the Desktop app type and download `client_secret.json`
3. Leave the OAuth consent screen in the Testing status and add your account as a test user (see [Limitations](#limitations))
4. Set `oauthCredentialsPath` to the downloaded file, outside the repository
5. On first use the plugin replies with a sign-in link. Open it, then paste the code back into the chat

## Commands

| Command | What it does |
|---|---|
| `/yt` | Channel status |
| `/yt reply [dry]` | Review comments and draft replies, or only preview them |
| `/yt drafts` | Replies awaiting your approval |
| `/yt approve <draftId> [...]` | Post approved drafts |
| `/yt discard <draftId> [...]` | Drop drafts |
| `/yt list <videoId>` | Comments on a video |
| `/yt get <commentId>` | One comment with its thread |
| `/yt delete <commentId>` | Delete a comment |
| `/yt moderate <commentId> <status>` | `published`, `heldForReview` or `rejected` |
| `/yt help` | All commands and options |

You can also ask in plain language, for example "check the new comments".

## Configuration

| Key | Default | Description |
|---|---|---|
| `channelId` | required | YouTube channel ID |
| `oauthCredentialsPath` | required | Path to Google OAuth `client_secret.json` |
| `oauthTokenPath` | `~/.openclaw/data/openclaw-youtube/token.json` | Where the OAuth token is stored |
| `channelIdentity` | `example` | Identity used by default |
| `identitiesDir` | bundled `identities/` | Directory with your own identity files |
| `aiDisclosure` | `(AI-assisted reply)` | Text appended to every reply; empty turns it off |
| `videoIds` | none | Specific videos to check, instead of the recent ones |
| `maxRecentVideos` | `5` | Recent videos to check |
| `maxCommentsPerVideo` | `50` | Comments to fetch per video |
| `maxCommentAgeDays` | `7` | Ignore older comments |
| `minCommentLength` | `3` | Ignore shorter comments |
| `geminiApiKey` | none | Use the Gemini API directly |
| `geminiModel` | `gemini-2.0-flash` | Gemini model |
| `pollIntervalMinutes` | `120` | Background check interval, `0` turns it off |

## Identities

An identity is a text file: optional metadata, a `---` line, then the prompt. See [`identities/example.txt`](identities/example.txt). Keep your own in `identitiesDir`, outside the repository.

## Limitations

- Code-level approval covers replies only. Before deleting, rejecting or banning, the agent is told to ask you, but nothing in the plugin enforces it.
- If the connection drops while a reply is being posted, the plugin cannot tell whether it went through. It drops the draft, shows its text and asks you to check YouTube, so that nothing is posted twice.
- Sign-in uses Google's copy-and-paste (out-of-band) flow, which Google [blocks for OAuth apps in production](https://developers.google.com/identity/protocols/oauth2/resources/oob-migration). Keep the OAuth consent screen in the Testing status.
- Drafts are kept in memory, so a gateway restart drops those not yet approved.
- The tests replace the YouTube API with mocks. They do not cover the live API or the sign-in flow.

## Development

```bash
npm run lint    # type check
npm test        # unit tests
npm run build   # compile to dist/
```

[CLAUDE.md](CLAUDE.md) describes the architecture.

## License

[MIT](LICENSE)
