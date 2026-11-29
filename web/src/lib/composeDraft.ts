// The message being written in a session's Compose window and not sent or postponed yet. Kept on the
// session's node (`.hangar/compose/<id>.json`), so a long prompt survives a reload and is there to carry
// on with when the session is opened on another device. Saved as it is typed; sending, postponing or
// discarding it, or emptying the box, forgets it. Image paths only, as the postponed pool keeps them.
import type { Api } from "./api";
import type { PostponedImage } from "./postponed";

export interface ComposeDraft {
  text: string;
  images: PostponedImage[];
  /**
   * Where the message was first written: the chat's message box ("chat"), whose text stays there until
   * the Compose window sends or postpones it and so is cleared then too, or anywhere else ("draft").
   */
  source: "chat" | "draft";
}

const isImage = (v: unknown): v is PostponedImage =>
  !!v && typeof (v as PostponedImage).path === "string" && typeof (v as PostponedImage).fullPath === "string";

/** The session's unsent message, or null when there is none (or it can't be read). */
export async function loadComposeDraft(api: Api, sessionId: string): Promise<ComposeDraft | null> {
  try {
    const v = (await api.getComposeDraft(sessionId)) as Partial<ComposeDraft> | null;
    if (!v || typeof v.text !== "string") return null;
    const images = Array.isArray(v.images) ? v.images.filter(isImage) : [];
    if (!v.text.trim() && images.length === 0) return null;
    return { text: v.text, images, source: v.source === "chat" ? "chat" : "draft" };
  } catch {
    return null;
  }
}

/** Keep the session's unsent message, or forget it (null). False when the node didn't take it. */
export async function saveComposeDraft(api: Api, sessionId: string, draft: ComposeDraft | null): Promise<boolean> {
  const empty = !draft || (!draft.text.trim() && draft.images.length === 0);
  try {
    await api.putComposeDraft(sessionId, empty ? null : JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}
