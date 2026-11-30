/** A person, keyed on the identity provider's `sub`. The subject itself stays inside the accounts service. */
export interface Principal {
  id: string;
  subject: string;
  displayName: string | null;
  profileCheckedAt: Date | null;
  createdAt: Date;
  lastSeenAt: Date;
}

export interface PrincipalStore {
  /** Inserts the principal on first sight, otherwise bumps `LastSeenAt`. */
  upsertBySubject(subject: string): Promise<Principal>;
}
