import React from "react";
import { createPortal } from "react-dom";

interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  variant?: "danger" | "primary";
}

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmText = "Удалить",
  cancelText = "Отмена",
  variant = "danger",
}: ConfirmDialogProps) {
  if (!open) return null;

  const confirmColor = variant === "danger" 
    ? "bg-rose-500/90 hover:bg-rose-500 text-white border-rose-500/30"
    : "bg-blue-500/90 hover:bg-blue-500 text-white border-blue-500/30";

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center">
      <div 
        className="absolute inset-0 bg-black/50 backdrop-blur-sm" 
        onClick={onClose} 
        aria-hidden="true"
      />
      <div className="relative z-[101] w-full max-w-md mx-4">
        <div className="rounded-xl border border-[#22252C] bg-[#14161B] p-6 shadow-2xl">
          <h3 className="text-lg font-semibold text-[#ECEEF2] mb-2">{title}</h3>
          <p className="text-[#8A8F98] mb-6">{message}</p>
          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg border border-[#22252C] bg-[#1E2128] text-[#ECEEF2] text-sm font-medium transition hover:bg-[#252930]"
            >
              {cancelText}
            </button>
            <button
              type="button"
              onClick={() => {
                onConfirm();
                onClose();
              }}
              className={`px-4 py-2 rounded-lg border text-sm font-medium transition ${confirmColor}`}
            >
              {confirmText}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}