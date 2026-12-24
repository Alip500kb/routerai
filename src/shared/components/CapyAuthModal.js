"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import PropTypes from "prop-types";
import { Modal, Button } from "@/shared/components";

/**
 * Capy OAuth modal — browser-tab login.
 *
 * "Login dengan Google" starts a Clerk OAuth sign-in
 * (POST /api/oauth/capy { action: "authorize" }), opens the Google sign-in URL
 * in a new browser tab, and polls GET /api/oauth/capy?signInId=... until the
 * callback route has saved the connection. No Capy desktop app or desktop
 * session files are involved.
 */
export default function CapyAuthModal({ isOpen, providerInfo, reconnectConnectionId, onSuccess, onClose }) {
  const [phase, setPhase] = useState("idle"); // idle | waiting | error
  const [authUrl, setAuthUrl] = useState(null);
  const [windowOpened, setWindowOpened] = useState(false);
  const [error, setError] = useState(null);

  const onSuccessRef = useRef(onSuccess);
  const onCloseRef = useRef(onClose);
  const openedRef = useRef(false);
  const pollRef = useRef(null);

  useEffect(() => {
    onSuccessRef.current = onSuccess;
    onCloseRef.current = onClose;
  }, [onSuccess, onClose]);

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const startPolling = useCallback(
    (signInId) => {
      stopPolling();
      pollRef.current = setInterval(async () => {
        try {
          const res = await fetch(`/api/oauth/capy?signInId=${encodeURIComponent(signInId)}`, { cache: "no-store" });
          const data = await res.json().catch(() => ({}));
          if (data.status === "completed" && data.result?.success) {
            stopPolling();
            onSuccessRef.current?.(data.result.connection);
            onCloseRef.current?.();
          } else if (data.status === "failed") {
            stopPolling();
            setError(data.error || "Login Capy gagal");
            setPhase("error");
          }
        } catch {
          /* keep polling */
        }
      }, 1500);
    },
    [stopPolling]
  );

  useEffect(() => {
    if (isOpen) {
      if (!openedRef.current) {
        openedRef.current = true;
        setPhase("idle");
        setAuthUrl(null);
        setWindowOpened(false);
        setError(null);
      }
      return;
    }
    openedRef.current = false;
    stopPolling();
    setPhase("idle");
    setAuthUrl(null);
    setWindowOpened(false);
    setError(null);
  }, [isOpen, stopPolling]);

  useEffect(() => () => stopPolling(), [stopPolling]);

  const handleConnect = useCallback(async () => {
    setError(null);
    setPhase("waiting");
    try {
      const res = await fetch("/api/oauth/capy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "authorize",
          origin: window.location.origin,
          ...(reconnectConnectionId ? { reconnectConnectionId } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.url) {
        throw new Error(data.error || "Gagal memulai login Capy");
      }
      setAuthUrl(data.url);
      setWindowOpened(Boolean(data.windowOpened));
      if (!data.windowOpened) window.open(data.url, "_blank");
      startPolling(data.signInId);
    } catch (err) {
      setError(err?.message || "Gagal memulai login Capy");
      setPhase("error");
    }
  }, [reconnectConnectionId, startPolling]);

  const handleClose = useCallback(() => {
    stopPolling();
    onCloseRef.current?.();
  }, [stopPolling]);

  const modalTitle = reconnectConnectionId
    ? `Reconnect ${providerInfo?.name || "Capy"}`
    : `Connect ${providerInfo?.name || "Capy"}`;

  return (
    <Modal isOpen={isOpen} title={modalTitle} onClose={handleClose} size="lg">
      <div className="flex flex-col gap-4">
        {phase === "idle" && (
          <>
            <div className="bg-sidebar p-4 rounded-lg flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-primary text-base">open_in_browser</span>
                <span className="text-sm font-semibold">Login lewat tab browser</span>
              </div>
              <p className="text-xs text-text-muted">
                xrouter membuka jendela browser khusus untuk login Google (Clerk) seperti aplikasi Capy.
                Setelah login, browser akan menanyakan untuk membuka <b>xrouter</b> — klik Buka/Open. Koneksi
                Capy tersimpan otomatis — tidak perlu aplikasi Capy desktop atau file sesi desktop.
              </p>
            </div>

            <div className="flex gap-2">
              <Button onClick={handleConnect} fullWidth>
                Login dengan Google
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </>
        )}

        {phase === "waiting" && (
          <>
            <div className="text-center py-6">
              <div className="size-12 mx-auto mb-3 rounded-full bg-primary/10 flex items-center justify-center">
                <span className="material-symbols-outlined text-2xl text-primary animate-spin">
                  progress_activity
                </span>
              </div>
              <p className="text-sm font-medium">
                {windowOpened ? "Menunggu login di jendela browser xrouter..." : "Menunggu login di tab browser..."}
              </p>
              <p className="text-xs text-text-muted mt-2">
                {windowOpened
                  ? "Jendela browser xrouter sudah dibuka dengan profil terpisah. Login Google di jendela itu, lalu klik Buka/Open saat browser menanyakan untuk membuka xrouter. Tab ini akan tersambung otomatis."
                  : "Selesaikan login Google di tab yang sudah dibuka, lalu klik Buka/Open saat browser menanyakan untuk membuka xrouter. Tab ini akan tersambung otomatis."}
              </p>
            </div>

            <div className="flex gap-2">
              {authUrl && !windowOpened && (
                <a
                  href={authUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg border border-border text-sm text-text-main hover:bg-sidebar"
                >
                  <span className="material-symbols-outlined text-base">open_in_new</span>
                  Buka tab login lagi
                </a>
              )}
              <Button onClick={handleClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </>
        )}

        {phase === "error" && (
          <div className="text-center py-6">
            <div className="size-16 mx-auto mb-4 rounded-full bg-danger-bg flex items-center justify-center">
              <span className="material-symbols-outlined text-3xl text-danger">error</span>
            </div>
            <h3 className="text-lg font-semibold mb-2">Login Gagal</h3>
            <p className="text-sm text-danger mb-4 break-words">{error}</p>
            <div className="flex gap-2">
              <Button onClick={handleConnect} variant="secondary" fullWidth>
                Coba Lagi
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

CapyAuthModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  providerInfo: PropTypes.shape({ name: PropTypes.string }),
  reconnectConnectionId: PropTypes.string,
  onSuccess: PropTypes.func,
  onClose: PropTypes.func.isRequired,
};
