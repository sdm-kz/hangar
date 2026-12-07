import { useMemo } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { NotesEditor } from "@/components/NotesEditor";
import { useApi } from "@/lib/node";
import { conversationNotesSource, useNotesDoc } from "@/lib/sessionNotes";

/**
 * The notes of a conversation no listed session holds — a Recent entry's, whose session was taken out
 * of the list while its notes stayed in its folder — edited the way a session's Notes tab edits them.
 * Whatever is still waiting to be saved goes as it closes.
 */
export function NotesDialog({
  title,
  folder,
  conversation,
  onClose,
}: {
  title: string;
  folder: string;
  conversation: string;
  onClose: () => void;
}) {
  const api = useApi();
  const source = useMemo(() => conversationNotesSource(api, folder, conversation), [api, folder, conversation]);
  const doc = useNotesDoc(source);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open) return;
        void doc.flush();
        onClose();
      }}
    >
      <DialogContent className="flex h-[min(42rem,85dvh)] max-w-2xl flex-col gap-0 overflow-hidden p-0">
        <div className="shrink-0 border-b px-4 py-3 pr-10">
          <DialogTitle className="truncate text-base">Notes — {title}</DialogTitle>
          <DialogDescription className="truncate font-mono text-xs">{folder}</DialogDescription>
        </div>
        <NotesEditor doc={doc} folder={folder} autoFocus />
      </DialogContent>
    </Dialog>
  );
}
