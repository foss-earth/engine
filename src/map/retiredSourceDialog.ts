import type { RetiredMapSource, RetiredSourceKind } from "./sourceRetirement.js";

export const RETIRED_SOURCE_DISMISSAL_STORAGE_KEY = "foss-earth.retiredSourceDismissed.v1";

export interface RetiredSourceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface RetiredSourceDismissalStore {
  isDismissed(source: Pick<RetiredMapSource, "kind" | "sourceId" | "sourceVersion">): boolean;
  dismiss(source: Pick<RetiredMapSource, "kind" | "sourceId" | "sourceVersion">): void;
  clear(kind: RetiredSourceKind, sourceId: string, sourceVersion?: string): void;
}

export interface RetiredSourceDialogOptions {
  readonly document: Document;
  readonly storage?: RetiredSourceStorage | null;
  readonly onSwitch: (retired: RetiredMapSource) => void;
  readonly onDismiss?: (retired: RetiredMapSource) => void;
}

export interface RetiredSourceDialogHandle {
  readonly element: HTMLElement;
  update(retired: RetiredMapSource | null): void;
  clearDismissal(kind: RetiredSourceKind, sourceId: string, sourceVersion?: string): void;
  isOpen(): boolean;
  destroy(): void;
}

function dismissalKey(source: Pick<RetiredMapSource, "kind" | "sourceId" | "sourceVersion">): string {
  return `${source.kind}:${source.sourceId}@${source.sourceVersion}`;
}

function defaultStorage(doc: Document): RetiredSourceStorage | null {
  try {
    return doc.defaultView?.localStorage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  } catch {
    return null;
  }
}

function readDismissedKeys(storage: RetiredSourceStorage | null): Set<string> {
  if (!storage) return new Set();
  try {
    const raw = storage.getItem(RETIRED_SOURCE_DISMISSAL_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0));
  } catch {
    return new Set();
  }
}

function writeDismissedKeys(storage: RetiredSourceStorage | null, keys: Set<string>): void {
  if (!storage) return;
  try {
    storage.setItem(RETIRED_SOURCE_DISMISSAL_STORAGE_KEY, JSON.stringify([...keys]));
  } catch {
    // Ignore storage quota / private mode failures; in-memory dismissals still hold for the session.
  }
}

export function createRetiredSourceDismissalStore(storage: RetiredSourceStorage | null): RetiredSourceDismissalStore {
  const keys = readDismissedKeys(storage);
  return {
    isDismissed(source) {
      return keys.has(dismissalKey(source));
    },
    dismiss(source) {
      const key = dismissalKey(source);
      if (keys.has(key)) return;
      keys.add(key);
      writeDismissedKeys(storage, keys);
    },
    clear(kind, sourceId, sourceVersion) {
      let changed = false;
      if (sourceVersion !== undefined) {
        changed = keys.delete(dismissalKey({ kind, sourceId, sourceVersion }));
      } else {
        const prefix = `${kind}:${sourceId}@`;
        for (const existing of [...keys]) {
          if (existing.startsWith(prefix)) {
            keys.delete(existing);
            changed = true;
          }
        }
      }
      if (changed) writeDismissedKeys(storage, keys);
    },
  };
}

function kindDescription(kind: RetiredSourceKind, label: string): string {
  if (kind === "elevation") {
    return `The elevation provider "${label}" appears to have been retired or removed, so terrain heights can no longer load from it.`;
  }
  if (kind === "vector") {
    return `The vector data provider "${label}" appears to have been retired or removed, so map labels and overlays can no longer load from it.`;
  }
  return `The provider for "${label}" appears to have retired or removed this map, so its tiles can no longer load.`;
}

function formatObservedTime(isoTimestamp: string): string {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) return isoTimestamp;
  try {
    return `${parsed.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })} (${isoTimestamp})`;
  } catch {
    return isoTimestamp;
  }
}

let dialogIdCounter = 0;

/**
 * Shared accessible modal dialog announcing a retired/removed map, elevation, or
 * vector source, with one-click switching to a working source and per-source
 * dismissal persistence.
 */
export function createRetiredSourceDialog(
  container: HTMLElement,
  options: RetiredSourceDialogOptions,
): RetiredSourceDialogHandle {
  const doc = options.document;
  const store = createRetiredSourceDismissalStore(
    options.storage === undefined ? defaultStorage(doc) : options.storage,
  );
  const instanceId = ++dialogIdCounter;
  const titleId = `retiredSourceDialogTitle-${instanceId}`;
  const bodyId = `retiredSourceDialogBody-${instanceId}`;

  const overlay = doc.createElement("div");
  overlay.className = "modal-overlay retired-source-modal";
  overlay.hidden = true;
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", titleId);
  overlay.setAttribute("aria-describedby", bodyId);

  const card = doc.createElement("div");
  card.className = "modal-card retired-source-modal__card";

  const title = doc.createElement("h2");
  title.id = titleId;
  title.className = "modal-title";

  const summary = doc.createElement("p");
  summary.id = bodyId;
  summary.className = "retired-source-modal__summary";

  const details = doc.createElement("dl");
  details.className = "retired-source-modal__details";

  const makeRow = (labelText: string): HTMLElement => {
    const dt = doc.createElement("dt");
    dt.textContent = labelText;
    const dd = doc.createElement("dd");
    details.append(dt, dd);
    return dd;
  };

  const sourceField = makeRow("Source");
  const observedField = makeRow("Observed");
  const hostField = makeRow("Host");
  const whenField = makeRow("When");

  const actions = doc.createElement("div");
  actions.className = "retired-source-modal__actions";

  const switchBtn = doc.createElement("button");
  switchBtn.type = "button";
  switchBtn.className = "modal-dismiss retired-source-modal__switch";

  const dismissBtn = doc.createElement("button");
  dismissBtn.type = "button";
  dismissBtn.className = "modal-dismiss retired-source-modal__dismiss";
  dismissBtn.textContent = "Dismiss";

  actions.append(switchBtn, dismissBtn);
  card.append(title, summary, details, actions);
  overlay.append(card);
  container.append(overlay);

  let current: RetiredMapSource | null = null;
  let lastKnownRetired: RetiredMapSource | null = null;
  let open = false;
  let destroyed = false;
  let previousFocus: HTMLElement | null = null;

  function focusableButtons(): HTMLButtonElement[] {
    return [switchBtn, dismissBtn].filter(button => !button.hidden && !button.disabled);
  }

  function closeDialog(restoreFocus: boolean): void {
    if (!open) return;
    open = false;
    overlay.hidden = true;
    const target = previousFocus;
    previousFocus = null;
    if (restoreFocus && target && target.isConnected && typeof target.focus === "function") {
      try {
        target.focus();
      } catch {
        // Ignore if target can no longer receive focus.
      }
    }
  }

  function showDialog(retired: RetiredMapSource): void {
    current = retired;
    title.textContent = `${retired.sourceLabel} is no longer available`;
    summary.textContent = kindDescription(retired.kind, retired.sourceLabel);
    sourceField.textContent = `${retired.sourceLabel} (${retired.sourceId})`;
    observedField.textContent = retired.observedReason || `HTTP ${retired.observedStatus}`;
    hostField.textContent = retired.host;
    whenField.textContent = formatObservedTime(retired.detectedAt);
    whenField.title = retired.detectedAt;

    if (retired.replacementId && retired.replacementLabel) {
      switchBtn.hidden = false;
      switchBtn.textContent = `Switch to ${retired.replacementLabel}`;
    } else {
      switchBtn.hidden = true;
      switchBtn.textContent = "";
    }

    if (!open) {
      const active = doc.activeElement;
      previousFocus = active && active !== doc.body && typeof (active as HTMLElement).focus === "function"
        ? (active as HTMLElement)
        : null;
      open = true;
      overlay.hidden = false;
      const firstFocusable = focusableButtons()[0];
      firstFocusable?.focus();
    }
  }

  function handleDismiss(): void {
    const retired = current;
    current = null;
    if (retired) {
      store.dismiss(retired);
    }
    closeDialog(true);
    if (retired) {
      options.onDismiss?.(retired);
    }
  }

  function handleSwitch(): void {
    const retired = current;
    if (!retired) return;
    current = null;
    closeDialog(true);
    options.onSwitch(retired);
  }

  function onOverlayClick(event: MouseEvent): void {
    if (event.target === overlay) handleDismiss();
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      handleDismiss();
      return;
    }
    if (event.key === "Tab") {
      const focusables = focusableButtons();
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = doc.activeElement;
      if (event.shiftKey) {
        if (active === first || !overlay.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !overlay.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  overlay.addEventListener("click", onOverlayClick);
  switchBtn.addEventListener("click", handleSwitch);
  dismissBtn.addEventListener("click", handleDismiss);
  doc.addEventListener("keydown", onKeyDown, true);

  return {
    element: overlay,

    update(retired) {
      if (destroyed) return;
      lastKnownRetired = retired;
      if (!retired) {
        current = null;
        closeDialog(true);
        return;
      }
      if (store.isDismissed(retired)) {
        if (open && current && dismissalKey(current) === dismissalKey(retired)) {
          current = null;
          closeDialog(true);
        }
        return;
      }
      showDialog(retired);
    },

    clearDismissal(kind, sourceId, sourceVersion) {
      if (destroyed) return;
      store.clear(kind, sourceId, sourceVersion);
      if (
        lastKnownRetired
        && lastKnownRetired.kind === kind
        && lastKnownRetired.sourceId === sourceId
        && (sourceVersion === undefined || lastKnownRetired.sourceVersion === sourceVersion)
        && !store.isDismissed(lastKnownRetired)
      ) {
        showDialog(lastKnownRetired);
      }
    },

    isOpen() {
      return open;
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      closeDialog(false);
      overlay.removeEventListener("click", onOverlayClick);
      switchBtn.removeEventListener("click", handleSwitch);
      dismissBtn.removeEventListener("click", handleDismiss);
      doc.removeEventListener("keydown", onKeyDown, true);
      overlay.remove();
    },
  };
}
