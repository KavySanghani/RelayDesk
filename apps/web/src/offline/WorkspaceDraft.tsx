import { documentStateSchema, utf8ByteLength } from "@relaydesk/contracts";
import {
  type AdapterPort, ContinuityController, OwnerDatabase, type OwnerFence, OwnerRepository, type AdapterValues, type CaptureState,
} from "@relaydesk/continuity";
import { liveQuery } from "dexie";
import { type Ref, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from "react";

export interface WorkspaceDraftHandle {
  flush(): Promise<boolean>;
  cancelRestore(): void;
  restorePort(): AdapterPort<"editor"> | null;
  finishRestore(): void;
}

type Selection = NonNullable<AdapterValues["editor"]["selection"]>;
type PendingCaret = { selection: Selection; timer: ReturnType<typeof setTimeout> };

function readSelection(editor: HTMLTextAreaElement): Selection {
  return { start: editor.selectionStart, end: editor.selectionEnd, direction: editor.selectionDirection };
}

function sameSelection(first: Selection | null, second: Selection): boolean {
  return first?.start === second.start && first.end === second.end && first.direction === second.direction;
}

const documentByteLimit = 16 * 1024;
const byteCount = new Intl.NumberFormat("en-US");

export function WorkspaceDraft({ workspaceId, fence, initial, onStorageFailure, readOnly = false, restoreInStudio = false, ref }: {
  workspaceId: string;
  fence: OwnerFence;
  initial: string;
  onStorageFailure(failed: boolean): void;
  readOnly?: boolean;
  restoreInStudio?: boolean;
  ref?: Ref<WorkspaceDraftHandle>;
}) {
  const { ownerId, token, generation } = fence;
  const editor = useRef<HTMLTextAreaElement>(null);
  const active = useRef<ContinuityController>(null);
  const restorePort = useRef<AdapterPort<"editor">>(null);
  const restoring = useRef(false);
  const remoteSelection = useRef(false);
  const lastSelection = useRef<Selection | null>(null);
  const pendingCaret = useRef<PendingCaret | null>(null);
  const [body, setBody] = useState(initial);
  const [status, setStatus] = useState<CaptureState | null>(null);
  const [unstaged, setUnstaged] = useState(false);
  const volatile = useRef(false);
  const descriptionId = useId();
  const headingId = useId();
  const errorId = useId();
  const bytes = useMemo(() => utf8ByteLength(body), [body]);
  const invalid = bytes > documentByteLimit ? "The draft exceeds 16 KiB (16,384 UTF-8 bytes). Shorten it or select the text to copy." :
    unstaged && !documentStateSchema.shape.body.safeParse(body).success ? "Remove unsupported characters or select the text to copy." : null;

  function cancelRestore() {
    restoring.current = false;
    remoteSelection.current = false;
    active.current?.cancelRestore();
  }

  const finishCaret = useCallback((controller: ContinuityController | null) => {
    const pending = pendingCaret.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingCaret.current = null;
    controller?.capture("editor", { selection: pending.selection });
  }, []);

  function stageBody(textarea: HTMLTextAreaElement): boolean {
    const controller = active.current;
    finishCaret(null);
    if (!controller?.capture("editor", { body: textarea.value })) return false;
    const selection = readSelection(textarea);
    lastSelection.current = selection;
    pendingCaret.current = { selection, timer: setTimeout(() => finishCaret(controller), 250) };
    return true;
  }

  async function flush() {
    const controller = active.current;
    const textarea = editor.current;
    if (!controller || !textarea) return false;
    const ready = !unstaged || (!invalid && stageBody(textarea));
    if (ready && unstaged) {
      volatile.current = false;
      setUnstaged(false);
    }
    finishCaret(controller);
    return (await controller.writes.flush("editor")) && ready;
  }

  useImperativeHandle(ref, () => ({
    flush, cancelRestore, restorePort: () => restorePort.current,
    finishRestore() { restoring.current = false; },
  }));

  useEffect(() => {
    const db = new OwnerDatabase(ownerId);
    const access = { ownerId, token, generation };
    const repository = new OwnerRepository(db);
    const controller = new ContinuityController(repository, access, workspaceId);
    active.current = controller;
    let hasSavedSelection = false;
    const unsubscribe = controller.writes.subscribe((key, state) => {
      if (key === "editor") {
        setStatus(state);
        if (state === "failed" || state === "saved") onStorageFailure(state === "failed");
      }
    });
    let remoteFrame = 0;
    const committed = liveQuery(async () => {
      const projection = await repository.projection(access, workspaceId);
      return projection?.entities.find((row) => row.entityType === "document")?.state.body;
    }).subscribe({
      next(next) {
        const state = controller.writes.status("editor");
        if (next === undefined || volatile.current || (state !== null && state !== "saved")) return;
        if (editor.current?.value !== next) {
          remoteSelection.current = true;
          cancelAnimationFrame(remoteFrame);
          remoteFrame = requestAnimationFrame(() => { remoteSelection.current = false; });
        }
        setBody(next);
      },
    });
    const port: AdapterPort<"editor"> = {
      apply(value, signal) { if (!signal.aborted) setBody(value.body); },
      applyAfterRender(value, signal) {
        const textarea = editor.current;
        if (!textarea || signal.aborted) return;
        hasSavedSelection = value.selection !== null;
        if (value.selection) {
          const { start, end, direction } = value.selection;
          const length = textarea.value.length;
          textarea.setSelectionRange(Math.min(start, length), Math.min(end, length), direction);
        }
        lastSelection.current = readSelection(textarea);
      },
      read() {
        const textarea = editor.current;
        return textarea ? {
          body: textarea.value,
          selection: hasSavedSelection ? readSelection(textarea) : null,
        } : null;
      },
    };
    restorePort.current = port;
    const unregister = controller.register("editor", port);
    const flushOnVisibility = () => {
      finishCaret(controller);
      void controller.writes.flush("editor");
    };
    document.addEventListener("visibilitychange", flushOnVisibility);
    restoring.current = true;
    if (!restoreInStudio) {
      void controller.restore({ datasetAvailable: false }).catch(() => undefined).finally(() => {
        if (active.current === controller) restoring.current = false;
      });
    }
    return () => {
      document.removeEventListener("visibilitychange", flushOnVisibility);
      finishCaret(controller);
      active.current = null;
      restorePort.current = null;
      unregister();
      unsubscribe();
      committed.unsubscribe();
      cancelAnimationFrame(remoteFrame);
      remoteSelection.current = false;
      void controller.writes.flush("editor").finally(() => { controller.close(); db.close(); });
    };
  }, [ownerId, token, generation, workspaceId, onStorageFailure, finishCaret, restoreInStudio]);

  const unsaved = unstaged || status === "failed";
  return (
    <section className="card stack" aria-labelledby={headingId}>
      <h2 id={headingId}>Investigation notes</h2>
      <label className="stack">
        Draft notes
        <textarea
          id="document-editor"
          data-semantic-anchor="document-editor"
          ref={editor}
          rows={6}
          value={body}
          readOnly={readOnly}
          aria-describedby={invalid ? `${descriptionId} ${errorId}` : descriptionId}
          aria-invalid={invalid !== null}
          onPointerDown={cancelRestore}
          onKeyDown={cancelRestore}
          onChange={(event) => {
            const textarea = event.currentTarget;
            cancelRestore();
            setBody(textarea.value);
            const staged = stageBody(textarea);
            volatile.current = !staged;
            setUnstaged(!staged);
          }}
          onSelect={(event) => {
            if (readOnly || unstaged || restoring.current || remoteSelection.current) return;
            const selection = readSelection(event.currentTarget);
            if (sameSelection(lastSelection.current, selection)) return;
            finishCaret(null);
            if (active.current?.capture("editor", { selection })) {
              lastSelection.current = selection;
            }
          }}
          onBlur={() => { void flush(); }}
        />
      </label>
      <p className="quiet" id={descriptionId}>{byteCount.format(bytes)} / 16,384 UTF-8 bytes</p>
      {invalid || unsaved ? (
        <>
          <p className="error-message" id={errorId} role="alert">
            {invalid ?? "This draft has unsaved changes. Copy the text above or try saving again."}
          </p>
          <button className="button button-secondary" type="button" onClick={() => {
            const textarea = editor.current;
            if (!textarea) return;
            cancelRestore();
            textarea.focus();
            textarea.select();
            lastSelection.current = readSelection(textarea);
          }}>
            Select draft to copy
          </button>
          {!invalid && <button className="button button-secondary" type="button" onClick={() => { void flush(); }}>Retry local save</button>}
        </>
      ) : status && <output>{status === "saved" ? "Draft saved locally" : "Saving draft on this device…"}</output>}
    </section>
  );
}
