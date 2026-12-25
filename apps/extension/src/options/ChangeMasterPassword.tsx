import React, { useState } from "react";
import InteractiveHoverButton from "../popup/InteractiveHoverButton";
import { MIN_MASTER_PASSWORD_LENGTH, newPasswordProblem, requestPasswordChange } from "../services/masterPassword";

const EMPTY = { current: "", next: "", confirmation: "" };

/** The "Master password" section of the options page. The work itself is changeMasterPassword() in background/vaultManager.ts. */
export function ChangeMasterPassword() {
  const [fields, setFields] = useState(EMPTY);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setChanged(false);
    const problem = newPasswordProblem(fields.next, fields.confirmation);
    setError(problem);
    if (problem) return;

    setChanging(true);
    const failure = await requestPasswordChange(fields.current, fields.next);
    setChanging(false);
    if (failure) {
      setError(failure);
      return;
    }
    setFields(EMPTY);
    setChanged(true);
  };

  const field = (name: keyof typeof EMPTY, label: string, autoComplete: string) => (
    <label className="form-field">
      <span className="item-meta">{label}</span>
      <input
        type="password"
        className="text-input"
        autoComplete={autoComplete}
        value={fields[name]}
        onChange={(e) => setFields({ ...fields, [name]: e.target.value })}
        disabled={changing}
        required
      />
    </label>
  );

  return (
    <div className="section">
      <h2 className="section-title">Master password</h2>
      <ul className="notes">
        <li>Export a backup first, with the button above.</li>
        <li>If you forget the new password, nobody can reset it.</li>
        <li>Your other devices will ask for the new password. Let them finish syncing first.</li>
        <li>Old .clyro backups still open with the old password, so export a fresh one afterwards.</li>
      </ul>

      <form className="form" onSubmit={handleSubmit}>
        {field("current", "Current master password", "current-password")}
        {field("next", `New master password (at least ${MIN_MASTER_PASSWORD_LENGTH} characters)`, "new-password")}
        {field("confirmation", "New master password again", "new-password")}

        {error && (
          <div className="form-message form-message--error" role="alert">
            {error}
          </div>
        )}
        {changed && (
          <div className="form-message" role="status">
            Master password changed. Export a fresh backup now.
          </div>
        )}

        <InteractiveHoverButton type="submit" disabled={changing}>
          {changing ? "Changing..." : "Change Master Password"}
        </InteractiveHoverButton>
      </form>
    </div>
  );
}
