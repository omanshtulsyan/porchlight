import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { LocalSettings, LocalSettingsPatch, UiState, Visibility } from "./types";

// One typed wrapper per Rust command. Argument keys are camelCase; Tauri maps them to snake_case.

export const getState = () => invoke<UiState>("get_state");
export const checkServer = (url: string) => invoke<void>("check_server", { url });

export const signUp = (server: string, username: string, password: string) =>
  invoke<{ recoveryCode: string }>("sign_up", { server, username, password });
export const logIn = (server: string, username: string, password: string) =>
  invoke<void>("log_in", { server, username, password });
export const logOut = () => invoke<void>("log_out");
export const recover = (server: string, username: string, recoveryCode: string, newPassword: string) =>
  invoke<{ recoveryCode: string }>("recover", { server, username, recoveryCode, newPassword });
export const changePassword = (oldPassword: string, newPassword: string) =>
  invoke<void>("change_password", { oldPassword, newPassword });
export const regenRecoveryCode = (password: string) =>
  invoke<{ recoveryCode: string }>("regen_recovery_code", { password });
export const deleteAccount = (password: string) => invoke<void>("delete_account", { password });

export const sendFriendRequest = (username: string) =>
  invoke<{ status: string }>("send_friend_request", { username });
export const acceptRequest = (id: string) => invoke<void>("accept_request", { id });
export const declineRequest = (id: string) => invoke<void>("decline_request", { id });
export const removeFriend = (userId: string) => invoke<void>("remove_friend", { userId });
export const blockUser = (userId: string) => invoke<void>("block_user", { userId });
export const unblockUser = (userId: string) => invoke<void>("unblock_user", { userId });
export const setVisibility = (userId: string, level: Visibility) =>
  invoke<void>("set_visibility", { userId, level });

export const setInvisible = (on: boolean) => invoke<void>("set_invisible", { on });
export const setDefaultVisibility = (level: Visibility) => invoke<void>("set_default_visibility", { level });
export const setDisplayName = (name: string) => invoke<void>("set_display_name", { name });

export const getLocalSettings = () => invoke<LocalSettings>("get_local_settings");
export const updateLocalSettings = (patch: LocalSettingsPatch) =>
  invoke<LocalSettings>("update_local_settings", { patch });
export const clearRecentApps = () => invoke<void>("clear_recent_apps");

export const getAutostart = () => invoke<boolean>("get_autostart");
export const setAutostart = (on: boolean) => invoke<void>("set_autostart", { on });
export const closeDashboard = () => invoke<void>("close_dashboard");

export const onState = (cb: (s: UiState) => void): Promise<UnlistenFn> =>
  listen<UiState>("state-changed", (e) => cb(e.payload));
export const onNavigate = (cb: (route: string) => void): Promise<UnlistenFn> =>
  listen<string>("navigate", (e) => cb(e.payload));
