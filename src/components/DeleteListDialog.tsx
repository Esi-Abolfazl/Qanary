import { useState } from "react";
import type { ListStatus } from "../types";
import { Dialog } from "./Dialog";

/** Asks before a list and all its services go. */
export function DeleteListDialog({
  list,
  onDelete,
  onClose,
}: {
  list: ListStatus;
  /** Resolves once the list is gone; a rejection keeps the dialog open and shows the message. */
  onDelete: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const count = list.services.length;

  async function handleDelete() {
    setBusy(true);
    setError("");
    try {
      await onDelete();
    } catch (err) {
      setError(`Couldn't delete the list. Try again. ${err instanceof Error ? err.message : err}`);
      setBusy(false);
    }
  }

  return (
    <Dialog
      className="modal-confirm"
      title={
        <>
          Delete "<bdi>{list.name}</bdi>"?
        </>
      }
      busy={busy}
      onClose={onClose}
    >
      <p className="modal-confirm-text">
        {count === 1 && "Its 1 service is deleted too. "}
        {count > 1 && `Its ${count} services are deleted too. `}
        {list.critical && "Alerts for this list stop too. "}
        You can't undo this.
      </p>
      {error && <p className="modal-error" role="alert">{error}</p>}
      <div className="modal-actions">
        <button type="button" className="modal-cancel" onClick={onClose} disabled={busy} data-autofocus>
          Cancel
        </button>
        <button type="button" className="modal-save modal-danger" onClick={handleDelete} disabled={busy}>
          {busy ? "Deleting…" : "Delete list"}
        </button>
      </div>
    </Dialog>
  );
}
