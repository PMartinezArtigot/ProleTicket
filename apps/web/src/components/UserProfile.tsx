
import { useEffect, useState } from "react";
import type { FormEvent } from "react";

type Locale = "en-GB" | "es-ES" | "ca-ES";

interface Profile {
  userId: string;
  displayName: string | null;
  email: string | null;
  preferredLocale: Locale;
  createdAt: string;
  updatedAt: string | null;
}

interface ProfileResponse {
  profile: Profile;
}

interface UserProfileProps {
  userId: string;
}

async function requestProfile(
  expectedUserId: string,
  init?: RequestInit,
): Promise<Profile> {
  const response = await fetch("/api/profile/me", {
    ...init,
    credentials: "same-origin",
    cache: "no-store",
  });

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(
      data?.error ?? `HTTP ${response.status}`,
    );
  }

  if (!data?.profile) {
    throw new Error("Invalid profile response");
  }

  const result = data as ProfileResponse;

  // Do not display another account's profile
  // if the browser session has changed.
  if (result.profile.userId !== expectedUserId) {
    throw new Error(
      "Authenticated account has changed. Sign in again.",
    );
  }

  return result.profile;
}

function formatDate(
  value: string,
  locale: Locale,
): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

export default function UserProfile({
  userId,
}: UserProfileProps) {
  const [profile, setProfile] =
    useState<Profile | null>(null);

  const [displayName, setDisplayName] =
    useState("");

  const [email, setEmail] =
    useState("");

  const [locale, setLocale] =
    useState<Locale>("en-GB");

  const [loading, setLoading] =
    useState(true);

  const [busy, setBusy] =
    useState(false);

  const [revision, setRevision] =
    useState(0);

  const [error, setError] =
    useState("");

  const [notice, setNotice] =
    useState("");

  // Retrieve the user's existing profile.
  useEffect(() => {
    const controller = new AbortController();

    void requestProfile(userId, {
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) {
          return;
        }

        setProfile(result);
        setDisplayName(result.displayName ?? "");
        setEmail(result.email ?? "");
        setLocale(result.preferredLocale);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setProfile(null);

          setError(
            err instanceof Error
              ? err.message
              : "Unable to retrieve profile",
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => controller.abort();
  }, [userId, revision]);

  // Reload the authoritative database values.
  function reloadProfile() {
    setLoading(true);
    setProfile(null);
    setError("");
    setNotice("");
    setRevision((value) => value + 1);
  }

  const dirty =
    profile !== null &&
    (
      displayName.trim() !==
        (profile.displayName ?? "") ||
      email.trim() !==
        (profile.email ?? "") ||
      locale !== profile.preferredLocale
    );

  const disabled =
    busy || loading || profile === null;

  // Submit the updated profile.
  async function saveProfile(
    event: FormEvent<HTMLFormElement>,
  ) {
    event.preventDefault();

    if (disabled || !dirty) {
      return;
    }

    setBusy(true);
    setError("");
    setNotice("");

    try {
      const updated = await requestProfile(
        userId,
        {
          method: "PUT",

          headers: {
            "Content-Type": "application/json",
          },

          body: JSON.stringify({
            expectedUserId: userId,
            displayName: displayName.trim() || null,
            email: email.trim() || null,
            preferredLocale: locale,
          }),
        },
      );

      setProfile(updated);
      setDisplayName(updated.displayName ?? "");
      setEmail(updated.email ?? "");
      setLocale(updated.preferredLocale);

      setNotice("Profile updated successfully.");
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Unable to update profile",
      );

      // Require a successful refresh before
      // another modification can be attempted.
      setProfile(null);
    } finally {
      setBusy(false);
    }
  }

  // Restore the last successfully loaded values.
  function resetForm() {
    if (!profile || busy) {
      return;
    }

    setDisplayName(profile.displayName ?? "");
    setEmail(profile.email ?? "");
    setLocale(profile.preferredLocale);
    setError("");
    setNotice("");
  }

  return (
    <section>
      <h2>User profile</h2>

      <p>
        Profile information is stored off-chain.
        Your wallet and application permissions
        cannot be modified here.
      </p>

      {loading && <p>Loading profile...</p>}

      {!loading && profile && (
        <>
          <p>
            <strong>Registered:</strong>{" "}
            {formatDate(profile.createdAt, locale)}
          </p>

          <p>
            <strong>Last profile update:</strong>{" "}
            {profile.updatedAt
              ? formatDate(profile.updatedAt, locale)
              : "Not updated yet"}
          </p>

          <form onSubmit={saveProfile}>
            <fieldset disabled={disabled}>
              <legend>Personal information</legend>

              <p>
                <label htmlFor="profile-display-name">
                  Display name
                </label>

                <br />

                <input
                  id="profile-display-name"
                  type="text"
                  maxLength={80}
                  value={displayName}
                  onChange={(event) =>
                    setDisplayName(event.target.value)
                  }
                  autoComplete="nickname"
                  placeholder="Optional display name"
                />
              </p>

              <p>
                <label htmlFor="profile-email">
                  Email address
                </label>

                <br />

                <input
                  id="profile-email"
                  type="email"
                  maxLength={254}
                  value={email}
                  onChange={(event) =>
                    setEmail(event.target.value)
                  }
                  autoComplete="email"
                  placeholder="Optional email address"
                />
              </p>

              <p>
                Email is optional and unverified.
                It is not used for authentication
                or wallet recovery.
              </p>

              <p>
                <label htmlFor="profile-locale">
                  Regional preference
                </label>

                <br />

                <select
                  id="profile-locale"
                  value={locale}
                  onChange={(event) =>
                    setLocale(event.target.value as Locale)
                  }
                >
                  <option value="en-GB">
                    English (United Kingdom)
                  </option>

                  <option value="es-ES">
                    Spanish (Spain)
                  </option>

                  <option value="ca-ES">
                    Catalan (Spain)
                  </option>
                </select>
              </p>

              <p>
                Regional preference controls date
                formatting, not interface language.
              </p>

              <button
                type="submit"
                disabled={disabled || !dirty}
              >
                {busy ? "Saving..." : "Save profile"}
              </button>

              {" "}

              <button
                type="button"
                disabled={disabled || !dirty}
                onClick={resetForm}
              >
                Cancel changes
              </button>
            </fieldset>
          </form>
        </>
      )}

      <p>
        <button
          type="button"
          disabled={loading || busy}
          onClick={reloadProfile}
        >
          Refresh profile
        </button>
      </p>

      {notice && (
        <p role="status">{notice}</p>
      )}

      {error && (
        <p role="alert">{error}</p>
      )}
    </section>
  );
}
