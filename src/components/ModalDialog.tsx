import { useLayoutEffect, useRef, type ReactNode, type MouseEvent } from 'react';

interface ModalDialogProps {
  label: string;
  className: string;
  onClose: () => void;
  children: ReactNode;
}

/** Native modal: focus containment, Escape, top layer and inert background. */
function isBackdropClick(event: MouseEvent<HTMLDialogElement>): boolean {
  if (event.target !== event.currentTarget) return false;
  const rect = event.currentTarget.getBoundingClientRect();
  return event.clientX < rect.left || event.clientX > rect.right ||
    event.clientY < rect.top || event.clientY > rect.bottom;
}

export function ModalDialog({ label, className, onClose, children }: ModalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const beganOnBackdrop = useRef(false);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => { if (dialog.open) dialog.close(); };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-label={label}
      className={`fixed inset-0 m-auto p-0 bg-transparent border-0 w-[calc(100%_-_2rem)] max-h-[calc(100dvh_-_2rem)] overflow-y-auto backdrop:bg-slate-900/45 backdrop:backdrop-blur-[2px] ${className}`}
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={event => {
        beganOnBackdrop.current = isBackdropClick(event);
      }}
      onClick={event => {
        if (beganOnBackdrop.current && isBackdropClick(event)) onClose();
        beganOnBackdrop.current = false;
      }}
    >
      {children}
    </dialog>
  );
}
