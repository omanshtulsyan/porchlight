// Mirrors the JSON the Rust core sends (serde camelCase). Keep in sync with
// app/src-tauri/src/{protocol,settings,core,commands}.rs.

export type Visibility = "full" | "status" | "hidden";
export type ViewState = "online" | "idle" | "offline";
export type DeviceState = "active" | "idle";
export type Connection = "signedOut" | "connecting" | "online" | "offline" | "updateRequired";

export interface User {
  id: string;
  username: string;
  displayName: string;
}

export interface FriendRequest {
  id: string;
  user: User;
  createdAt: number;
}

export interface PresenceView {
  id: string;
  username: string;
  displayName: string;
  state: ViewState;
  app: string | null;
  appSince: number | null;
  idleSince: number | null;
  lastSeen: number | null;
}

export interface PersonUi {
  user: User;
  presence: PresenceView;
  line: string;
  visibility: Visibility;
  isFriend: boolean;
}

export interface OwnUi {
  state: DeviceState;
  app: string | null;
  paused: boolean;
  invisible: boolean;
}

export interface UiState {
  signedIn: boolean;
  server: string;
  /** The build's official server, whatever server was used last. */
  officialServer: string;
  me: User | null;
  connection: Connection;
  own: OwnUi;
  people: PersonUi[];
  incoming: FriendRequest[];
  outgoing: FriendRequest[];
  blocks: User[];
  defaultVisibility: Visibility;
  serverNowMs: number;
}

export interface LocalSettings {
  serverUrl: string;
  deviceId: string;
  idleThresholdSecs: number;
  exclusions: string[];
  neverIdle: string[];
  nameOverrides: Record<string, string>;
  recentApps: string[];
  paused: boolean;
}

export type LocalSettingsPatch = Partial<
  Pick<LocalSettings, "serverUrl" | "idleThresholdSecs" | "exclusions" | "neverIdle" | "nameOverrides" | "paused">
>;

/** What every failed command rejects with. */
export interface CmdError {
  code: string;
  message: string;
}

export function errMessage(e: unknown): string {
  if (e && typeof e === "object" && "message" in e && typeof (e as CmdError).message === "string") {
    return (e as CmdError).message;
  }
  return typeof e === "string" ? e : "Something went wrong";
}
