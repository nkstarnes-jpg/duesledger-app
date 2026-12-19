"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [linkEmail, setLinkEmail] = useState("");
  const [linkSent, setLinkSent] = useState(false);
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const supabase = createClient();
    const { error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });
    setBusy(false);
    if (error) {
      setError(error.message);
      return;
    }
    router.push("/");
    router.refresh();
  }

  // Homeowners sign in with a magic link — no password to remember.
  // The link lands on /auth/callback, which exchanges the code and
  // claims the owner's records (see claim_owner_portal).
  async function onSendLink(e: React.FormEvent) {
    e.preventDefault();
    setLinkBusy(true);
    setLinkError(null);
    const supabase = createClient();
    const { error } = await supabase.auth.signInWithOtp({
      email: linkEmail,
      options: {
        emailRedirectTo: `${window.location.origin}/auth/callback?next=/`,
      },
    });
    setLinkBusy(false);
    if (error) {
      setLinkError(error.message);
      return;
    }
    setLinkSent(true);
  }

  return (
    <div className="auth-wrap">
      <div className="card">
        <h2>Board member sign in</h2>
        {error ? <div className="notice error">{error}</div> : null}
        <form onSubmit={onSubmit}>
          <label htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            required
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <div className="btn-row">
            <button className="btn" type="submit" disabled={busy}>
              {busy ? "Logging in…" : "Log in"}
            </button>
          </div>
        </form>
        <p className="small muted">
          No account yet? <Link href="/signup">Sign up</Link>
        </p>
      </div>

      <div className="card">
        <h2>Homeowner? Use a sign-in link</h2>
        <p className="muted">
          If you own a unit in an association that uses DuesLedger, enter
          the email your board has on file for you. We&rsquo;ll email you
          a one-time sign-in link — no password to remember. Your balance,
          payment history, and your association&rsquo;s documents will be
          waiting.
        </p>
        {linkError ? <div className="notice error">{linkError}</div> : null}
        {linkSent ? (
          <div className="notice info">
            Check your email — your sign-in link is on its way to{" "}
            {linkEmail}. It works once and expires shortly, so open it on
            this device.
          </div>
        ) : (
          <form onSubmit={onSendLink}>
            <label htmlFor="link-email">Email on file with your board</label>
            <input
              id="link-email"
              type="email"
              required
              autoComplete="email"
              value={linkEmail}
              onChange={(e) => setLinkEmail(e.target.value)}
            />
            <div className="btn-row">
              <button className="btn" type="submit" disabled={linkBusy}>
                {linkBusy ? "Sending…" : "Email me a sign-in link"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
