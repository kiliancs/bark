import { spawnSync } from "node:child_process"
import { existsSync, readlinkSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { join } from "node:path"

/**
 * The profile's folder in Application Support when `BARK_PROFILE_DIR` names none. The installed app keeps
 * the one the Electron Bark kept, `Bark`, whose files the same shell writes, so its sidebar, profiles,
 * themes and history carry over; what Chromium kept there (cookies, caches) is left as it was, its cookies
 * read once into the Rune app's Chromium (`electron-sign-ins.ts`). A run from the
 * workspace keeps its own, so it never takes the installed app's.
 */
const profileFolderName = (packaged: boolean) => (packaged ? "Kark" : "Kark Rune")

/**
 * The Electron Bark's process when one is running on `root` now: Chromium's `SingletonLock` names its
 * host and process (`<host>-<pid>`), and the process must still be an Electron Bark (an Electron app that is
 * `dev.bark.browser`), since a lock left by one that quit may name a process number something else has
 * since taken.
 */
export const electronHolding = (
	root: string,
	commandOf: (pid: number) => string | undefined = (pid) => {
		const ps = spawnSync("/bin/ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" })
		return ps.status === 0 ? ps.stdout.trim() : undefined
	},
	identifierOf: (app: string) => string | undefined = (app) => {
		const plist = join(app, "Contents", "Info.plist")
		const read = spawnSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", plist], {
			encoding: "utf8",
		})
		return read.status === 0 ? read.stdout.trim() : undefined
	},
): number | undefined => {
	let target: string
	try {
		target = readlinkSync(join(root, "SingletonLock"))
	} catch {
		return undefined
	}
	const at = target.lastIndexOf("-")
	const pid = Number(target.slice(at + 1))
	if (at < 0 || target.slice(0, at) !== hostname() || !Number.isInteger(pid) || pid <= 0) return undefined
	const command = commandOf(pid)
	const app = command && /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(command)?.[1]
	return app &&
		existsSync(join(app, "Contents", "Frameworks", "Electron Framework.framework")) &&
		identifierOf(app) === "dev.bark.browser"
		? pid
		: undefined
}

export const macProfile = (packaged: boolean) =>
	join(homedir(), "Library", "Application Support", profileFolderName(packaged))
export const checkProfile = (root: string) => {
	// The Electron Bark writes the same files and knows nothing of the lock below: both at once would
	// overwrite each other's sidebar.
	const electron = electronHolding(root)
	if (electron !== undefined)
		throw new Error(
			`The previous Bark (process ${electron}) is using ${root}. Quit it, then open Bark again.`,
		)
}
