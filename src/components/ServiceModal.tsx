import { useEffect, useId, useRef, useState } from "react";
import { endpointsToText, parseEndpoints, parseServiceLines } from "../utils/parseServices";
import type { Service, ServiceDraft } from "../types";
import { Dialog } from "./Dialog";
import { Segmented } from "./Segmented";

/** The service's block-check override: null follows the Settings switch. */
type BlockChoice = boolean | null;

/**
 * Add/edit modal for services.
 *
 * Add mode:  one textarea, each line = one service ("Label: h1, h2").
 * Edit mode: separate Name and Hosts fields, pre-filled from the stored Service, so saving
 *            can only ever produce that one service with the label as typed (no text grammar to
 *            round-trip through — the old `label: hosts` round-trip corrupted bare-host services).
 */
export function ServiceModal({
  mode,
  listName,
  initial,
  globalCheckBlock,
  onSave,
  onClose,
}: {
  mode: "add" | "edit";
  listName: string;
  initial?: Service; // the service being edited
  globalCheckBlock: boolean; // Settings' switch, which "Default" follows
  onSave: (drafts: ServiceDraft[]) => Promise<void>;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [label, setLabel] = useState(initial?.label ?? "");
  const [hosts, setHosts] = useState(initial ? endpointsToText(initial.endpoints) : "");
  const [checkBlock, setCheckBlock] = useState<BlockChoice>(initial?.check_block ?? null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // What can't be read in the field, shown under it. `error` is what the save itself reports.
  const [fieldError, setFieldError] = useState("");
  const blockId = useId();
  const nameId = useId();
  const hostsId = useId();
  const errId = useId();
  const hintId = useId();
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setLabel(initial?.label ?? "");
    setHosts(initial ? endpointsToText(initial.endpoints) : "");
    setCheckBlock(initial?.check_block ?? null);
    setError("");
    setFieldError("");
  }, [initial]);

  function parse(): { drafts: ServiceDraft[]; invalid: string[] } {
    if (mode === "add") return parseServiceLines(text);
    const { endpoints, invalid } = parseEndpoints(hosts);
    if (endpoints.length === 0) return { drafts: [], invalid };
    return { drafts: [{ label: label.trim() || endpoints[0].host, endpoints }], invalid };
  }

  /** Advice for the likeliest cause of an unreadable entry, or none. */
  function hintFor(invalid: string[]): string {
    if (invalid.some((l) => l.includes("[") || l.includes("::"))) return ". IPv6 addresses aren't supported.";
    const ports = invalid.flatMap((l) => [...l.matchAll(/[^\s:,،]+:(\d+)\s*(?=[,،\/]|$)/g)]);
    if (ports.some((m) => Number(m[1]) < 1 || Number(m[1]) > 65535)) return ". Use a port from 1 to 65535.";
    if (mode === "add" && invalid.some((l) => l.includes(":")))
      return '. Write "Name: host.com", with a space after the colon.';
    return "";
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const parsed = parse();
    const { invalid } = parsed;
    const drafts = parsed.drafts.map((d) => ({ ...d, check_block: checkBlock }));
    if (invalid.length > 0) {
      const hint = hintFor(invalid);
      // Three at most, and cut: a long list would push Save out of the dialog.
      const shown = invalid.slice(0, 3).map((s) => (s.length > 60 ? `${s.slice(0, 60)}…` : s));
      const more = invalid.length > 3 ? ` and ${invalid.length - 3} more` : "";
      rejectField(`Can't read: ${shown.join(" · ")}${more}${hint}`);
      return;
    }
    if (drafts.length === 0) {
      rejectField("Enter at least one valid host.");
      return;
    }
    setBusy(true);
    clearError();
    try {
      await onSave(drafts);
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  const title = mode === "add" ? `Add service to ${listName}` : `Edit service in ${listName}`;
  const submitLabel = busy ? (mode === "add" ? "Adding…" : "Saving…") : (mode === "add" ? "Add" : "Save");
  const clearError = () => {
    setError("");
    setFieldError("");
  };
  function rejectField(message: string) {
    setError("");
    setFieldError(message);
    fieldRef.current?.focus();
  }
  const fieldProps = {
    ref: fieldRef,
    "aria-invalid": !!fieldError,
    "aria-describedby": fieldError ? `${errId} ${hintId}` : hintId,
  };
  const underField = (
    <>
      {fieldError && <p className="modal-error" id={errId} role="alert">{fieldError}</p>}
      <p className="modal-hint" id={hintId}>
        {mode === "add"
          ? "One service per line. Separate its hosts with commas. The name is optional."
          : "One host per line. Add :port for anything other than 443."}
      </p>
    </>
  );

  return (
    <Dialog title={title} className="modal-service" busy={busy} onClose={onClose}>
      <form onSubmit={handleSubmit} className="modal-form">
        <div className="modal-fields">
        {mode === "add" ? (
          <>
            <div className="modal-row">
              <textarea
                className="modal-textarea"
                placeholder={"Name: host1.com, host2.com:8080, host3.com\nOther service: api.example.com"}
                value={text}
                onChange={(e) => { setText(e.target.value); clearError(); }}
                rows={5}
                disabled={busy}
                aria-label="Services"
                data-autofocus
                {...fieldProps}
              />
            </div>
            {underField}
          </>
        ) : (
          <>
            <label className="modal-field-label" htmlFor={nameId}>Name (optional)</label>
            <div className="modal-row">
              <input
                id={nameId}
                className="modal-name-input"
                dir="auto"
                placeholder="Name"
                value={label}
                onChange={(e) => { setLabel(e.target.value); clearError(); }}
                disabled={busy}
              />
            </div>
            <label className="modal-field-label" htmlFor={hostsId}>Hosts</label>
            <div className="modal-row">
              <textarea
                id={hostsId}
                className="modal-textarea modal-hosts"
                placeholder={"host1.com\nhost2.com:8080"}
                value={hosts}
                onChange={(e) => { setHosts(e.target.value); clearError(); }}
                rows={Math.min(6, Math.max(2, hosts.split("\n").length))}
                disabled={busy}
                data-autofocus
                {...fieldProps}
              />
            </div>
            {underField}
          </>
        )}
        <div className="modal-block-row">
          <span className="modal-block-label">
            <span id={blockId}>
              Block check
            </span>
            <button
              type="button"
              className="icon-help"
              aria-expanded={helpOpen}
              aria-label="What does this do?"
              title="What does this do?"
              onClick={() => setHelpOpen((o) => !o)}
            >
              ?
            </button>
          </span>
          <Segmented<BlockChoice>
            className="seg-block"
            labelledBy={blockId}
            options={[
              [null, `Default (${globalCheckBlock ? "on" : "off"})`],
              [true, "On"],
              [false, "Off"],
            ]}
            value={checkBlock}
            onChange={setCheckBlock}
            disabled={busy}
          />
        </div>
        {helpOpen && (
          <p className="modal-hint modal-block-help" role="note">
            Experimental. Some sites on Cloudflare or Akamai refuse your IP, often a VPN's, and show a block
            page. Qanary normally counts them as Up. Turn this on to mark them Blocked. Default follows
            Settings › Block check.
          </p>
        )}
        </div>
        {error && <p className="modal-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="modal-cancel" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="modal-save" disabled={busy}>
            {submitLabel}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
