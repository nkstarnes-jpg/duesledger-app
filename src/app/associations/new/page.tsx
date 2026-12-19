import { createAssociation } from "./actions";

export default async function NewAssociationPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;

  return (
    <>
      <h1>Set up an association</h1>
      <p className="muted" style={{ maxWidth: "640px" }}>
        This creates the association, makes you its treasurer, and sets up
        the two funds every association starts with — <strong>Operating</strong>{" "}
        and <strong>Reserve</strong> — kept separate from day one. You can
        import the owner roster next.
      </p>
      {error ? <div className="notice error">{error}</div> : null}
      <div className="card" style={{ maxWidth: "640px" }}>
        <form action={createAssociation}>
          <label htmlFor="legal_name">Legal name (as on corporate records)</label>
          <input id="legal_name" name="legal_name" type="text" required />

          <label htmlFor="display_name">Display name (what owners see)</label>
          <input id="display_name" name="display_name" type="text" />

          <label htmlFor="association_type">Type</label>
          <select id="association_type" name="association_type" defaultValue="condo">
            <option value="condo">Condominium association</option>
            <option value="hoa">Homeowners association (HOA)</option>
            <option value="co_op">Cooperative</option>
            <option value="other">Other</option>
          </select>

          <label htmlFor="address_line">Street address</label>
          <input id="address_line" name="address_line" type="text" />

          <label htmlFor="city">City</label>
          <input id="city" name="city" type="text" />

          <label htmlFor="state">State (2-letter)</label>
          <input id="state" name="state" type="text" maxLength={2} />

          <label htmlFor="zip">ZIP</label>
          <input id="zip" name="zip" type="text" />

          <label htmlFor="fiscal_year_start_month">Fiscal year starts (month)</label>
          <select
            id="fiscal_year_start_month"
            name="fiscal_year_start_month"
            defaultValue="1"
          >
            {[
              "January", "February", "March", "April", "May", "June",
              "July", "August", "September", "October", "November", "December",
            ].map((name, i) => (
              <option key={name} value={i + 1}>
                {name}
              </option>
            ))}
          </select>

          <div className="btn-row">
            <button className="btn" type="submit">
              Create association
            </button>
          </div>
        </form>
      </div>
    </>
  );
}
