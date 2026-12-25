import { useEffect, useId, useRef, useState } from "react";
import { Dialog } from "./Dialog";

export function ListModal({
  mode,
  initial,
  onSave,
  onClose,
}: {
  mode: "add" | "edit";
  initial: { name: string; icon: string; critical: boolean };
  onSave: (name: string, icon: string, critical: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial.name);
  const [icon, setIcon] = useState(initial.icon);
  const [critical, setCritical] = useState(initial.critical);
  const [busy, setBusy] = useState(false);
  const [nameMissing, setNameMissing] = useState(false);
  const [error, setError] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);
  const nameErrorId = useId();

  // Re-seed when the modal opens for a different list.
  useEffect(() => {
    setName(initial.name);
    setIcon(initial.icon);
    setCritical(initial.critical);
  }, [initial.name, initial.icon, initial.critical]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) {
      setNameMissing(true);
      nameRef.current?.focus();
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onSave(name.trim(), icon.trim(), critical);
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={mode === "add" ? "Add list" : "Edit list"} busy={busy} onClose={onClose}>
      <form onSubmit={handleSubmit} className="modal-form">
        <div className="modal-row">
          <input
            className="modal-icon-input"
            placeholder="🌐"
            value={icon}
            onChange={(e) => setIcon(e.target.value)}
            maxLength={4}
            aria-label="Icon"
            disabled={busy}
          />
          <input
            ref={nameRef}
            className="modal-name-input"
            placeholder="List name"
            value={name}
            onChange={(e) => { setName(e.target.value); setNameMissing(false); setError(""); }}
            data-autofocus
            aria-label="Name"
            aria-invalid={nameMissing}
            aria-describedby={nameMissing ? nameErrorId : undefined}
            disabled={busy}
          />
        </div>
        {nameMissing && (
          <p className="modal-error" id={nameErrorId} role="alert">Enter a list name.</p>
        )}
        <button
          type="button"
          role="switch"
          aria-checked={critical}
          className="modal-critical"
          onClick={() => setCritical((v) => !v)}
          disabled={busy}
          title="When on, this list going fully down raises a red alarm. When off, it only warns (yellow)."
        >
          <span className="modal-critical-label">
            Critical
            <small>All down turns the app red</small>
          </span>
          <span className="modal-switch" aria-hidden="true" />
        </button>
        {error && <p className="modal-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="modal-cancel" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="modal-save" disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
