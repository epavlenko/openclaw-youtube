/**
 * Draft queue: the boundary between what an agent may do and what a human decides.
 *
 * Agent tools can only add drafts. Posting happens in the `/yt approve` slash
 * command, which is sent by a person and is not exposed to the agent as a tool.
 *
 * Drafts live in memory, so a gateway restart drops everything not yet approved.
 */

import { randomBytes } from "node:crypto";

export interface Draft {
  id: string;
  commentId: string;
  /** The exact text that will be posted, disclosure included */
  text: string;
}

export class DraftQueue {
  private drafts = new Map<string, Draft>();

  /** Add a draft. A new draft for the same comment replaces the previous one. */
  add(commentId: string, text: string): Draft {
    for (const draft of this.drafts.values()) {
      if (draft.commentId === commentId) this.drafts.delete(draft.id);
    }
    let id: string;
    do {
      id = randomBytes(3).toString("hex");
    } while (this.drafts.has(id));
    const draft: Draft = { id, commentId, text };
    this.drafts.set(id, draft);
    return draft;
  }

  /** Remove a draft and return it, so the same draft cannot be posted twice. */
  take(id: string): Draft | undefined {
    const draft = this.drafts.get(id);
    this.drafts.delete(id);
    return draft;
  }

  /** Put a draft back under its own ID, unless a newer one for the comment exists. */
  restore(draft: Draft): void {
    const superseded = this.list().some((d) => d.commentId === draft.commentId);
    if (!superseded) this.drafts.set(draft.id, draft);
  }

  list(): Draft[] {
    return [...this.drafts.values()];
  }
}

/** Append the AI disclosure to a reply. An empty disclosure leaves the text as is. */
export function withDisclosure(text: string, disclosure: string): string {
  const body = text.trim();
  const note = disclosure.trim();
  if (!note || body.endsWith(note)) return body;
  return `${body}\n\n${note}`;
}
