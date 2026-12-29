import { useNavigate } from "@tanstack/react-router";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";

import { interruptedRecordingNotice } from "@t3tools/client-runtime/voice-input";
import { toastManager } from "../components/ui/toast";
import { useStableCallback } from "../hooks/useStableCallback";
import { recoverSavedRecordings } from "./savedRecordings";

let recovered = false;

/** Once per page load: finds dictations a reload or crash cut short, and says where they are. */
export function useRecoverSavedRecordings() {
  const navigate = useNavigate();
  const recover = useStableCallback(async () => {
    const interrupted = await recoverSavedRecordings();
    const m = await getMessages();
    const notice = interruptedRecordingNotice(interrupted, m);
    if (!notice) return;
    const toast = toastManager.add({
      type: "warning",
      timeout: 0,
      ...notice,
      actionProps: {
        children: m(msg("Open recordings")),
        onClick: () => {
          toastManager.close(toast);
          void navigate({ to: "/settings/voice", hash: "saved-recordings" });
        },
      },
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads browser storage once per page load
  useEffect(() => {
    if (recovered || typeof indexedDB === "undefined" || !navigator.locks) return;
    recovered = true;
    recover().catch(() => undefined);
  }, [recover]);
}
