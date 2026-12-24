import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Session } from "@supabase/supabase-js";
import { useQueryClient } from "@tanstack/react-query";
import { clearAuthHash, clearPendingLink, supabase } from "../lib/supabase";
import type { Profile } from "../lib/types";

interface AuthState {
  loading: boolean;
  session: Session | null;
  profile: Profile | null;
  /** Signed in, but the account's details couldn't be fetched (usually a dropped connection). */
  profileFailed: boolean;
  isStaff: boolean;
  isOwner: boolean;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [loading, setLoading] = useState(true);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [profileFailed, setProfileFailed] = useState(false);

  /** Who is signed in right now, for telling a new sign-in from the same person coming back to the tab. */
  const signedInAs = useRef<string | null>(null);

  const load = useCallback(async (s: Session | null) => {
    signedInAs.current = s?.user.id ?? null;
    setSession(s);
    if (!s) {
      setProfile(null);
      setProfileFailed(false);
      setLoading(false);
      return;
    }
    const { data: prof, error } = await supabase.from("profiles").select("*").eq("id", s.user.id).single();
    // Without the profile we can't tell an owner from a client, so say so rather than guess.
    setProfileFailed(!!error && !prof);
    if (prof || !error) setProfile(prof as Profile | null);
    setLoading(false);
  }, []);

  useEffect(() => {
    // getSession waits for supabase-js to pick up any session from a sign-in link first.
    supabase.auth.getSession().then(({ data }) => {
      clearAuthHash();
      // Already signed in, so an emailed sign-in link has nothing left to do.
      if (data.session) clearPendingLink();
      load(data.session);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      // supabase-js says "signed in" again every time the tab comes back into view. For the person
      // who's already signed in that's nothing new, and treating it as a fresh sign-in emptied every
      // page back to "Loading…" (losing anything half filled in) each time they switched tabs.
      const samePerson = event === "SIGNED_IN" && !!s && s.user.id === signedInAs.current;
      // Defer so we don't call Supabase inside its own auth callback.
      if (!samePerson && (event === "SIGNED_IN" || event === "SIGNED_OUT" || event === "USER_UPDATED")) {
        setTimeout(() => {
          queryClient.clear();
          load(s);
        }, 0);
      } else {
        setSession(s);
      }
    });
    return () => sub.subscription.unsubscribe();
  }, [load, queryClient]);

  const value: AuthState = {
    loading,
    session,
    profile,
    profileFailed,
    isStaff: profile?.role === "owner" || profile?.role === "staff",
    isOwner: profile?.role === "owner",
    refresh: async () => load((await supabase.auth.getSession()).data.session),
    signOut: async () => {
      await supabase.auth.signOut();
    },
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
