import { type ReviewerCommand, reviewerCommandSchema } from "@relaydesk/contracts";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useRevalidator } from "react-router";
import { ApiRequestError, type ExpectedSession, relayApi } from "../api/client";
import "./reviewers.css";

interface SharingProps {
  workspaceId: string;
  expected: ExpectedSession;
  offline: boolean;
}

function ReviewerAccess({ workspaceId, expected }: Omit<SharingProps, "offline">) {
  const { ownerId, sessionInstance } = expected;
  const { revalidate } = useRevalidator();
  const [position, setPosition] = useState({ after: null as string | null, refresh: 0 });
  const [page, setPage] = useState<Awaited<ReturnType<typeof relayApi.reviewers>> | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<ReviewerCommand | null>(null);
  const activeChange = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    void relayApi.reviewers(workspaceId, position.after, signal, { ownerId, sessionInstance }).then((data) => {
      if (!controller.signal.aborted) setPage(data);
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError(true);
    });
    return () => controller.abort();
  }, [workspaceId, position, ownerId, sessionInstance]);

  useEffect(() => () => { activeChange.current?.abort(); }, []);

  function load(after: string | null) {
    setLoadError(false);
    setPage(null);
    setPosition((previous) => ({ after, refresh: previous.refresh + 1 }));
  }

  async function send(command: ReviewerCommand) {
    if (activeChange.current) return;
    const controller = new AbortController();
    activeChange.current = controller;
    setPending(true);
    setMessage("");
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
      await relayApi.changeReviewer(workspaceId, command, signal, { ownerId, sessionInstance });
      if (controller.signal.aborted) return;
      // Reviewer changes can advance the workspace revision used by the lifecycle form.
      await revalidate();
      if (controller.signal.aborted) return;
      setUnconfirmed(null);
      if (command.operation === "grant") setEmail("");
      setMessage(command.operation === "grant" ? "Reviewer access granted." : "Reviewer access revoked.");
      load(null);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiRequestError && error.uncertain) {
        setUnconfirmed(command);
        setMessage("The sharing change could not be confirmed. Retry the same request or check current access.");
        return;
      }
      if (error instanceof ApiRequestError && error.status === 429) {
        setMessage("Too many sharing attempts. Wait before trying again.");
        return;
      }
      setUnconfirmed(null);
      if (error instanceof ApiRequestError && error.status === 422) {
        setMessage("Use the email of another existing RelayDesk account.");
      } else {
        setMessage("Sharing could not be updated. Check your session and connection.");
        load(null);
      }
    } finally {
      activeChange.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  function change(operation: ReviewerCommand["operation"], target: string) {
    const command = reviewerCommandSchema.safeParse({ operation, email: target, mutationId: crypto.randomUUID() });
    if (command.success) void send(command.data);
    else setMessage("Enter a valid account email address.");
  }

  function grant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    change("grant", email);
  }

  const locked = pending || unconfirmed !== null;
  return (
    <div className="stack">
      <p>Reviewers can see committed drafts, analysis and submitted reports while online. Revoking access blocks future reads. Reviewers may retain information they already saw.</p>
      <form className="stack" onSubmit={grant}>
        <label>
          Existing account email
          <input type="email" autoComplete="off" required maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} disabled={locked} />
        </label>
        <button className="button button-secondary" type="submit" disabled={locked}>Grant reviewer access</button>
      </form>
      {message && <output>{message}</output>}
      {unconfirmed && (
        <div className="stack">
          <button className="button button-secondary" type="button" disabled={pending} onClick={() => void send(unconfirmed)}>Retry sharing change</button>
          <button className="button button-secondary" type="button" disabled={pending} onClick={() => {
            setUnconfirmed(null);
            setMessage("");
            load(null);
          }}>Check current access</button>
        </div>
      )}
      {loadError && (
        <div className="stack">
          <p role="alert">Current reviewer access could not be loaded.</p>
          <button className="button button-secondary" type="button" onClick={() => load(null)}>Refresh reviewers</button>
        </div>
      )}
      {!loadError && !page && <output>Checking reviewer access…</output>}
      {page && (
        <>
          <h2>Current reviewers</h2>
          {page.reviewers.length === 0 ? <p>No reviewers on this page.</p> : (
            <ul className="stack">
              {page.reviewers.map(({ email: reviewer }) => (
                <li className="reviewer-entry" key={reviewer}>
                  <span>{reviewer}</span>
                  <button className="button button-secondary" type="button" disabled={locked} onClick={() => change("revoke", reviewer)} aria-label={`Revoke reviewer access for ${reviewer}`}>
                    Revoke access
                  </button>
                </li>
              ))}
            </ul>
          )}
          {position.after && <button className="button button-secondary" type="button" onClick={() => load(null)}>First page</button>}
          {page.nextCursor && <button className="button button-secondary" type="button" onClick={() => load(page.nextCursor)}>More reviewers</button>}
        </>
      )}
    </div>
  );
}

export function ReviewerSharing({ workspaceId, expected, offline }: SharingProps) {
  const [opened, setOpened] = useState(false);
  return (
    <details className="card stack" onToggle={(event) => setOpened(event.currentTarget.open)}>
      <summary>Share workspace</summary>
      {offline ? <p>Connect to manage reviewer access.</p> : opened && (
        <ReviewerAccess key={`${workspaceId}:${expected.ownerId}:${expected.sessionInstance}`} workspaceId={workspaceId} expected={expected} />
      )}
    </details>
  );
}
