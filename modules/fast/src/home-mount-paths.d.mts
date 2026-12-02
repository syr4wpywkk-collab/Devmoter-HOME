export const FAST_HOME_MOUNT: "/apps/fast/";
export const FAST_HOME_API: "/api/home/v1/workspaces/fast-ui/";
export function isFastHomeMounted(pathname?: string): boolean;
export function fastAppPath(path: string, pathname?: string): string;
export function fastWebSocketUrl(path: string, location?: Pick<Location, "pathname" | "origin">): string;
