import { X } from "lucide-react";

export function Modal({ open, title, onClose, children, footer = null, maxWidth = 680 }) {
  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      <div className="modal-panel" style={{ maxWidth }}>
        <div className="panel-header">
          <h3 style={{ margin: 0, fontSize: 16 }}>{title}</h3>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            aria-label="Close modal"
          >
            <X size={15} />
          </button>
        </div>
        <div className="panel-body">{children}</div>
        {footer ? <div className="panel-footer">{footer}</div> : null}
      </div>
    </div>
  );
}

export function Drawer({ open, title, onClose, children, footer = null, maxWidth = 640 }) {
  if (!open) return null;

  return (
    <div
      className="drawer-backdrop"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      <div className="drawer-panel" style={{ maxWidth }}>
        <div className="panel-header">
          <h3 style={{ margin: 0, fontSize: 16 }}>{title}</h3>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            aria-label="Close drawer"
          >
            <X size={15} />
          </button>
        </div>
        <div className="panel-body">{children}</div>
        {footer ? <div className="panel-footer">{footer}</div> : null}
      </div>
    </div>
  );
}
