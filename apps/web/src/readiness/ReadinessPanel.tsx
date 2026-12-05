import { useEffect, useState } from "react";
import { checkApiReadiness } from "./api-readiness";

const statusLabels = {
  checking: "Checking API",
  ready: "API ready",
  unavailable: "API unavailable",
};

type Status = keyof typeof statusLabels;

export function ReadinessPanel() {
  const [status, setStatus] = useState<Status>("checking");

  useEffect(() => {
    if (status !== "checking") {
      return;
    }

    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      setStatus("unavailable");
      controller.abort();
    }, 5000);

    function finish(result: Status) {
      window.clearTimeout(timeout);
      if (!controller.signal.aborted) {
        setStatus(result);
      }
    }

    void checkApiReadiness(controller.signal).then(
      (ready) => finish(ready ? "ready" : "unavailable"),
      () => finish("unavailable"),
    );

    return () => {
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [status]);

  return (
    <section className="readiness" aria-label="RelayDesk API readiness">
      <output className="api-status" data-status={status}>
        {statusLabels[status]}
      </output>
      <button
        className="refresh"
        disabled={status === "checking"}
        onClick={() => setStatus("checking")}
        type="button"
      >
        Check again
      </button>
    </section>
  );
}
