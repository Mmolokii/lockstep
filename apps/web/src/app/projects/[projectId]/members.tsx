"use client";

import type { ShareLink } from "@lockstep/db/links";
import type { RemovedPerson } from "@lockstep/db/members";
import type { Member } from "@lockstep/db/projects";
import type { Role } from "@lockstep/db/schema";
import { useState } from "react";
import { BUTTON, FIELD } from "../../api.ts";
import { closing, useChange } from "../../use-change.ts";
import { people } from "./share-links.tsx";

interface Props {
  projectId: string;
  /** The person looking. */
  me: string;
  members: Member[];
  /** For owners only: what they need to manage the others. */
  manage: { links: ShareLink[]; removed: RemovedPerson[] } | undefined;
}

type Answer = { closed: boolean };

const LAST_OWNER = "A project needs an owner. Make someone else an owner first.";
const ROLES: readonly Role[] = ["owner", "editor", "viewer"];

export function Members({ projectId, me, members, manage }: Props) {
  const { busy, message, setMessage, error, run } = useChange(projectId);
  /** Whose removal is being asked about; one's own ID means leaving. */
  const [asking, setAsking] = useState<string>();

  const setRole = async (member: Member, role: Role) => {
    const special = { 409: LAST_OWNER };
    const answer = await run<Answer>("PATCH", `members/${member.userId}`, { role }, special);
    if (answer) setMessage(`${member.name}'s role is now ${role}.${closing(answer.closed)}`);
  };

  const remove = async (member: Member, link: ShareLink | undefined) => {
    const answer = await run<Answer>("DELETE", `members/${member.userId}`);
    if (answer === undefined) return;
    setAsking(undefined);
    // After the removal, which also stops them from joining by another link.
    const also = link && (await run<Answer>("DELETE", `links/${link.id}`));
    if (link && also === undefined) return;
    const closed = answer.closed && (also?.closed ?? true);
    setMessage(`${member.name} removed${also ? ", and the link revoked" : ""}.${closing(closed)}`);
  };

  const leave = async () => {
    if (await run<Answer>("POST", "leave", {}, { 409: LAST_OWNER })) location.assign("/");
  };

  const allow = async (person: RemovedPerson) => {
    if (await run("DELETE", `removed/${person.userId}`)) {
      setMessage(`${person.name} can join by a link again.`);
    }
  };

  return (
    <section aria-labelledby="members" className="flex flex-col gap-3">
      <h2 id="members" className="text-xl font-semibold">
        Members
      </h2>
      {error !== undefined && <p role="alert">{error}</p>}
      {message !== undefined && <p role="status">{message}</p>}
      <ul className="flex flex-col gap-2">
        {members.map((member) => (
          <li key={member.userId} className="flex flex-wrap items-center gap-3">
            <span>
              {member.name} ({member.githubLogin}), {member.role}
              {member.userId === me && " (you)"}
            </span>
            {manage && (
              // A new role, from here or anywhere else, starts the choice again.
              <RoleForm
                key={member.role}
                member={member}
                busy={busy}
                onSave={(role) => setRole(member, role)}
              />
            )}
            {asking === member.userId ? (
              <Confirm
                member={member}
                leaving={member.userId === me}
                link={manage?.links.find((link) => link.id === member.linkId)}
                busy={busy}
                onConfirm={(link) => (member.userId === me ? leave() : remove(member, link))}
                onCancel={() => setAsking(undefined)}
              />
            ) : (
              (manage || member.userId === me) && (
                <button type="button" className={BUTTON} onClick={() => setAsking(member.userId)}>
                  {member.userId === me ? "Leave project" : `Remove ${member.name}`}
                </button>
              )
            )}
          </li>
        ))}
      </ul>
      {manage && manage.removed.length > 0 && (
        <>
          <h3 className="font-semibold">Removed: no link lets them back in</h3>
          <ul className="flex flex-col gap-2">
            {manage.removed.map((person) => (
              <li key={person.userId} className="flex flex-wrap items-center gap-3">
                <span>
                  {person.name} ({person.githubLogin})
                </span>
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  onClick={() => allow(person)}
                >
                  Let {person.name} join again
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function RoleForm({
  member,
  busy,
  onSave,
}: {
  member: Member;
  busy: boolean;
  onSave: (role: Role) => void;
}) {
  const [role, setRole] = useState(member.role);
  return (
    <>
      <select
        aria-label={`Role of ${member.name}`}
        value={role}
        onChange={(event) => setRole(event.currentTarget.value as Role)}
        className={FIELD}
      >
        {ROLES.map((r) => (
          <option key={r}>{r}</option>
        ))}
      </select>
      {/* Its own button: arrow keys change a select, and must not change what someone may do. */}
      {role !== member.role && (
        <button type="button" className={BUTTON} disabled={busy} onClick={() => onSave(role)}>
          Save role
        </button>
      )}
    </>
  );
}

function Confirm({
  member,
  leaving,
  link,
  busy,
  onConfirm,
  onCancel,
}: {
  member: Member;
  leaving: boolean;
  link: ShareLink | undefined;
  busy: boolean;
  onConfirm: (link: ShareLink | undefined) => void;
  onCancel: () => void;
}) {
  const [revoke, setRevoke] = useState(false);
  const others = (link?.members ?? 1) - 1;
  return (
    <span
      role="alertdialog"
      aria-label={leaving ? "Leave project" : `Remove ${member.name}`}
      className="flex flex-wrap items-center gap-2"
    >
      {leaving ? "You lose access to its documents." : "No link will let them back in."}
      {!leaving && link && (
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={revoke}
            onChange={(event) => setRevoke(event.currentTarget.checked)}
          />
          Also revoke the link they joined by
          {others > 0 && `, which removes ${people(others)} more`}
        </label>
      )}
      <button
        type="button"
        className={BUTTON}
        disabled={busy}
        onClick={() => onConfirm(revoke ? link : undefined)}
      >
        {leaving ? "Leave now" : "Remove now"}
      </button>
      <button type="button" className={BUTTON} onClick={onCancel}>
        Cancel
      </button>
    </span>
  );
}
