import { useState, type ReactNode } from "react";
import type { ListStatus, ServiceStatus } from "../types";
import { Dialog } from "./Dialog";

/** Asks before something goes for good. */
function ConfirmDelete({
  name,
  what,
  children,
  onDelete,
  onClose,
}: {
  name: string;
  what: "list" | "service";
  children: ReactNode;
  /** Resolves once it is gone; a rejection keeps the dialog open and shows the message. */
  onDelete: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function handleDelete() {
    setBusy(true);
    setError("");
    try {
      await onDelete();
    } catch (err) {
      setError(`Couldn't delete the ${what}. Try again. ${err instanceof Error ? err.message : err}`);
      setBusy(false);
    }
  }

  return (
    <Dialog
      className="modal-confirm"
      title={
        <>
          Delete "<bdi>{name}</bdi>"?
        </>
      }
      busy={busy}
      onClose={onClose}
    >
      <p className="modal-confirm-text">
        {children}
        You can't undo this.
      </p>
      {error && <p className="modal-error" role="alert">{error}</p>}
      <div className="modal-actions">
        <button type="button" className="modal-cancel" onClick={onClose} disabled={busy} data-autofocus>
          Cancel
        </button>
        <button type="button" className="modal-save modal-danger" onClick={handleDelete} disabled={busy}>
          {busy ? "Deleting…" : `Delete ${what}`}
        </button>
      </div>
    </Dialog>
  );
}

/** Asks before a list and all its services go. */
export function DeleteListDialog({
  list,
  ...rest
}: {
  list: ListStatus;
  onDelete: () => Promise<unknown>;
  onClose: () => void;
}) {
  const count = list.services.length;
  return (
    <ConfirmDelete name={list.name} what="list" {...rest}>
      {count === 1 && "Its 1 service is deleted too. "}
      {count > 1 && `Its ${count} services are deleted too. `}
      {list.critical && "Alerts for this list stop too. "}
    </ConfirmDelete>
  );
}

/** Asked for a service with several hosts, which are a chore to type again. */
export function DeleteServiceDialog({
  service,
  ...rest
}: {
  service: ServiceStatus;
  onDelete: () => Promise<unknown>;
  onClose: () => void;
}) {
  return (
    <ConfirmDelete name={service.label} what="service" {...rest}>
      {`Its ${service.endpoints.length} hosts are deleted too. `}
    </ConfirmDelete>
  );
}
