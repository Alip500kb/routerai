"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import PropTypes from "prop-types";
import { Card, Button, Badge } from "@/shared/components";

const TUNNEL_BADGES = {
  "not-wired": { variant: "default", label: "not wired" },
  connecting: { variant: "warning", label: "connecting" },
  connected: { variant: "success", label: "connected" },
  ready: { variant: "success", label: "ready" },
  stopped: { variant: "default", label: "stopped" },
  error: { variant: "error", label: "error" },
};

/**
 * Headless Capy device card.
 *
 * Shows enrollment state (online/offline), device id, worktree count and the
 * tunnel state. "Enroll headless device" starts the Capy device-code flow,
 * displays the user code + verification link, and polls until the device is
 * approved (credentials are then persisted by the API route).
 */
export default function CapyDeviceCard({ onChanged }) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [enrolling, setEnrolling] = useState(false);
  const [enrollData, setEnrollData] = useState(null);
  const [enrollStatus, setEnrollStatus] = useState("idle");
  const [busy, setBusy] = useState(null);

  const pollRef = useRef(null);
  const onChangedRef = useRef(onChanged);

  useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearTimeout(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => () => stopPolling(), [stopPolling]);

  const refreshStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/oauth/capy/device/status", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Status request failed (${res.status})`);
      setStatus(data);
      setError(null);
      return data;
    } catch (err) {
      setError(err?.message || "Failed to load device status");
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);

  const schedulePoll = useCallback(
    (deviceCode, intervalMs) => {
      stopPolling();
      let delay = intervalMs;
      const tick = async () => {
        try {
          const res = await fetch(
            `/api/oauth/capy/device/enroll?deviceCode=${encodeURIComponent(deviceCode)}`,
            { cache: "no-store" }
          );
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `Enrollment poll failed (${res.status})`);

          if (data.status === "approved") {
            stopPolling();
            setEnrollStatus("approved");
            const next = await refreshStatus();
            onChangedRef.current?.(next);
            return;
          }
          if (data.status === "denied" || data.status === "expired") {
            stopPolling();
            setEnrollStatus(data.status);
            return;
          }
          if (data.status === "slow_down") {
            delay = Math.min(delay + 5000, 30000);
          }
          pollRef.current = setTimeout(tick, delay);
        } catch (err) {
          stopPolling();
          setError(err?.message || "Enrollment polling failed");
          setEnrollStatus("error");
        }
      };
      pollRef.current = setTimeout(tick, delay);
    },
    [refreshStatus, stopPolling]
  );

  const handleEnroll = useCallback(async () => {
    stopPolling();
    setError(null);
    setEnrolling(true);
    setEnrollStatus("waiting");
    setEnrollData(null);
    try {
      const res = await fetch("/api/oauth/capy/device/enroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.deviceCode) {
        throw new Error(data.error || `Enrollment request failed (${res.status})`);
      }
      setEnrollData(data);
      const seconds = Number(data.pollIntervalSeconds) > 0 ? Number(data.pollIntervalSeconds) : 5;
      schedulePoll(data.deviceCode, seconds * 1000);
    } catch (err) {
      setError(err?.message || "Failed to start enrollment");
      setEnrollStatus("error");
    } finally {
      setEnrolling(false);
    }
  }, [schedulePoll, stopPolling]);

  const handleStart = useCallback(async () => {
    setBusy("start");
    setError(null);
    try {
      const res = await fetch("/api/oauth/capy/device/start", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Start tunnel failed (${res.status})`);
      await refreshStatus();
    } catch (err) {
      setError(err?.message || "Failed to start tunnel");
    } finally {
      setBusy(null);
    }
  }, [refreshStatus]);

  const handleStop = useCallback(async () => {
    setBusy("stop");
    setError(null);
    try {
      const res = await fetch("/api/oauth/capy/device/stop", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Stop tunnel failed (${res.status})`);
      await refreshStatus();
    } catch (err) {
      setError(err?.message || "Failed to stop tunnel");
    } finally {
      setBusy(null);
    }
  }, [refreshStatus]);

  const enrolled = Boolean(status?.enrolled);
  const tunnelState = status?.tunnelState || "not-wired";
  const tunnelBadge = TUNNEL_BADGES[tunnelState] || { variant: "default", label: tunnelState };
  const worktreeCount = Array.isArray(status?.worktrees) ? status.worktrees.length : 0;
  const lastError = error || status?.lastError || null;

  return (
    <Card
      title="Capy Headless Device"
      subtitle="Enroll this host as a Capy device and expose its worktrees"
      icon="devices"
      action={
        <Badge variant={enrolled ? "success" : "default"} dot>
          {enrolled ? "online" : "offline"}
        </Badge>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div className="rounded-lg border border-border bg-sidebar p-3">
            <div className="text-[11px] uppercase tracking-wide text-text-muted">Device ID</div>
            <div
              className="mt-1 truncate font-mono text-xs text-text-main"
              title={status?.deviceId || ""}
            >
              {loading && !status ? "Loading..." : status?.deviceId || "Not enrolled"}
            </div>
          </div>
          <div className="rounded-lg border border-border bg-sidebar p-3">
            <div className="text-[11px] uppercase tracking-wide text-text-muted">Worktrees</div>
            <div className="mt-1 text-sm font-semibold text-text-main">{worktreeCount}</div>
          </div>
          <div className="rounded-lg border border-border bg-sidebar p-3">
            <div className="text-[11px] uppercase tracking-wide text-text-muted">Tunnel</div>
            <div className="mt-1">
              <Badge variant={tunnelBadge.variant} dot>
                {tunnelBadge.label}
              </Badge>
            </div>
          </div>
        </div>

        {(status?.hostname || status?.orgId) && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-muted">
            {status?.hostname && (
              <span>
                Hostname: <span className="text-text-main">{status.hostname}</span>
              </span>
            )}
            {status?.orgId && (
              <span>
                Org: <span className="text-text-main">{status.orgId}</span>
              </span>
            )}
          </div>
        )}

        {lastError && (
          <div className="flex items-start gap-2 rounded-lg border border-danger-border bg-danger-bg px-3 py-2 text-xs text-danger-fg">
            <span className="material-symbols-outlined text-base leading-none">error</span>
            <span className="break-words">{lastError}</span>
          </div>
        )}

        {enrollStatus === "waiting" && enrollData && (
          <div className="flex flex-col gap-2 rounded-lg border border-border bg-sidebar p-4">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-base text-primary">key</span>
              <span className="text-sm font-semibold">Enrollment code</span>
            </div>
            <div className="font-mono text-2xl tracking-[0.2em] text-primary">
              {enrollData.userCode}
            </div>
            <p className="text-xs text-text-muted">
              Open the verification page and approve this device. This card updates automatically.
            </p>
            {enrollData.verificationUrl && (
              <a
                href={enrollData.verificationUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 break-all text-xs text-primary hover:underline"
              >
                <span className="material-symbols-outlined text-base">open_in_new</span>
                {enrollData.verificationUrl}
              </a>
            )}
          </div>
        )}

        {enrollStatus === "approved" && (
          <div className="rounded-lg border border-success-border bg-success-bg px-3 py-2 text-xs text-success-fg">
            Device enrolled. Credentials saved.
          </div>
        )}

        {(enrollStatus === "denied" || enrollStatus === "expired") && (
          <div className="rounded-lg border border-danger-border bg-danger-bg px-3 py-2 text-xs text-danger-fg">
            Enrollment {enrollStatus}.
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <Button onClick={handleEnroll} loading={enrolling} disabled={enrolling}>
            Enroll headless device
          </Button>
          <Button
            onClick={handleStart}
            variant="secondary"
            loading={busy === "start"}
            disabled={busy !== null}
          >
            Start tunnel
          </Button>
          <Button
            onClick={handleStop}
            variant="ghost"
            loading={busy === "stop"}
            disabled={busy !== null}
          >
            Stop tunnel
          </Button>
        </div>
      </div>
    </Card>
  );
}

CapyDeviceCard.propTypes = {
  onChanged: PropTypes.func,
};
