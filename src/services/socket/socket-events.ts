// EDIT TO: make another portal page live. Add its topic here and to the portal's socket.interface.ts,
// then call notifyChanged(topic) after the data is saved.

/** What a portal page can follow, and the permission that page needs. */
export const ADMIN_TOPICS = {
  monitoring: "system.monitoring.view",
  health: "system.health.view",
  errorLogs: "system.error_logs.view",
} as const;

export type AdminTopic = keyof typeof ADMIN_TOPICS;

/** Server to portal. Only says that something changed: the page loads the data from the API. */
export interface AdminServerEvents {
  changed: (topic: AdminTopic) => void;
  "permissions:changed": () => void;
}

/** Between our own processes. null = everyone. */
export interface AdminProcessEvents {
  recheck: (adminUserId: string | null) => void;
}

export interface AdminSocketData {
  adminUserId: string;
  sessionJti: string;
  /** When the access token runs out, in ms. */
  expiresAt: number;
  roleId: string;
  permissions: string[];
}
