"use client";

import { useState } from "react";

/**
 * Remove-a-board-member confirm: a plain "Remove" button that opens
 * the confirm inline (what they lose, what stays) before the form is
 * ever submitted — the same idea as the payment-reversal confirm, with
 * a real Cancel. The removal itself is the bound server action; the
 * database still refuses to remove the last board member.
 */
export default function RemoveMember({
  name,
  membershipId,
  removeAction,
}: {
  name: string;
  membershipId: string;
  removeAction: (formData: FormData) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);

  if (!open) {
    return (
      <button
        className="btn danger"
        type="button"
        onClick={() => setOpen(true)}
      >
        Remove
      </button>
    );
  }

  return (
    <form action={removeAction}>
      <input type="hidden" name="membership_id" value={membershipId} />
      <p className="small">
        Remove {name}? They lose board access right away. Their owner
        record and everything they entered stay.
      </p>
      <div className="btn-row">
        <button className="btn danger" type="submit">
          Remove
        </button>
        <button
          className="btn secondary"
          type="button"
          onClick={() => setOpen(false)}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
