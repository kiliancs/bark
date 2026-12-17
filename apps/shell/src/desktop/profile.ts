import { posix, win32 } from "node:path"

/** Workspace builds never claim the profile of an installed Bark. */
export const desktopProfile = (
	platform: "win32" | "linux",
	home: string,
	env: NodeJS.ProcessEnv,
	installed = false,
) => {
	const name = installed ? "Kark" : "Kark Rune"
	if (platform === "win32") return win32.join(env.APPDATA || win32.join(home, "AppData", "Roaming"), name)
	const base = env.XDG_CONFIG_HOME
	return posix.join(base && posix.isAbsolute(base) ? base : posix.join(home, ".config"), name)
}
