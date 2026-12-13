#!/bin/zsh
# Usage: scripts/pack-mac.sh [--arch arm64|x64] [--dry-run] [--adhoc]
#
# Packs Kark for the Mac at the version in apps/shell/package.json, for Apple Silicon (arm64, the
# default) or Intel (x64), into release/: Kark.app, the installer (Kark-<version>-<arch>.dmg when Chrome
# is available), the zip (Kark-<version>-<arch>.zip), and the update feed.
#
# Signs with BARK_SIGN_IDENTITY, or the Developer ID Application identity in the keychain. With --adhoc
# (or --dry-run when no Developer ID identity is in the keychain), signs ad-hoc (`-s -`) and skips
# notarization so you can install release/Kark.app directly into /Applications or share the zip.
set -euo pipefail

DRY_RUN=
ADHOC=
ARCH=arm64
while (( $# )); do
	case $1 in
		--dry-run) DRY_RUN=--dry-run ;;
		--adhoc) ADHOC=1; DRY_RUN=--dry-run ;;
		--arch) ARCH=${2:-}; shift ;;
		--arch=*) ARCH=${1#--arch=} ;;
		*) echo "usage: scripts/pack-mac.sh [--arch arm64|x64] [--dry-run] [--adhoc]" >&2; exit 1 ;;
	esac
	shift
done
[[ $ARCH == arm64 || $ARCH == x64 ]] || { echo "cannot pack for ${ARCH:-nothing}: use arm64 or x64" >&2; exit 1; }
RELEASES_REPO=${BARK_RELEASES_REPO:-kiliancs/bark}
NOTES_FILE=${BARK_RELEASE_NOTES_FILE:-}
ROOT=${0:A:h:h}
cd $ROOT

step() { print -P "%F{yellow}==>%f $1" }

VERSION=$(bun -e "console.log((await Bun.file('apps/shell/package.json').json()).version)")
IDENTITY=${BARK_SIGN_IDENTITY:-$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application:[^"]*\)".*/\1/p' | head -1)}
if [[ -z $IDENTITY ]]; then
	if [[ -n $ADHOC || $DRY_RUN == --dry-run ]]; then
		ADHOC=1
		IDENTITY="-"
		step "No Developer ID Application identity found: using ad-hoc signing (-)"
	else
		echo "no Developer ID Application identity in the keychain (pass --adhoc for a local release build)" >&2
		exit 1
	fi
fi
[[ -z $NOTES_FILE || -f $NOTES_FILE ]] || { echo "no notes file at $NOTES_FILE" >&2; exit 1; }
VMP_SIGN=
if [[ -n ${EVS_ACCOUNT_NAME:-} && -n ${EVS_PASSWD:-} ]]; then
	VMP_SIGN=1
elif [[ $DRY_RUN != --dry-run ]]; then
	echo "set EVS_ACCOUNT_NAME and EVS_PASSWD (castlabs EVS) to VMP-sign the release" >&2
	exit 1
fi

# Notarizes a zip or disk image and waits, failing unless Apple accepts it.
notarize() {
	local result
	if [[ -n ${ASC_KEY_PATH:-} ]]; then
		result=$(xcrun notarytool submit $1 --key $ASC_KEY_PATH --key-id $ASC_KEY_ID --issuer $ASC_ISSUER_ID \
			--wait --timeout 1h --output-format json)
	else
		result=$(asc notarization submit --file $1 --wait --poll-interval 20s --timeout 1h --output json)
	fi
	local notarized=$(print -r -- $result | bun -e "const r = await Bun.stdin.json(); console.log(r.status ?? r.data?.attributes?.status ?? '')")
	if [[ $notarized != Accepted ]]; then
		print -r -- $result >&2
		echo "notarizing ${1:t} did not succeed: $notarized" >&2
		return 1
	fi
}

WORK=$(mktemp -d)
trap 'rm -rf $WORK' EXIT
DMG=$ROOT/release/Kark-$VERSION-$ARCH.dmg
mkdir -p $ROOT/release

# --- Build -----------------------------------------------------------------------------------------
step "Building $VERSION for $ARCH"
(cd apps/ui && bunx vite build >/dev/null)
# The haptics helper, the Picture in Picture addon and the WebKit addon are built for both arches
# (apps/shell/scripts/build.ts).
(cd apps/shell && BARK_MAC_ARCH=$ARCH bun run build >/dev/null)
lipo apps/shell/dist/bark-security-key -verify_arch ${ARCH/x64/x86_64}
# Beta builds open DRM sites in WebKit (apps/shell/src/engine/electron/hybrid.ts): a build without the addon
# would quietly open them in Chromium, so packing stops instead unless --adhoc.
if [[ -z $ADHOC ]]; then
	lipo apps/shell/dist/embedded-webkit.node -verify_arch arm64 x86_64 ||
		{ echo "the shell's build did not make the universal WebKit addon (it needs Swift and Node's headers)" >&2; exit 1; }
fi

# --- Stage the app: the shell's bundles, its two runtime libraries, and the UI as a resource -------
step "Staging the app"
mkdir -p $WORK/app/dist $WORK/ui
# Every preload the build makes (`*.cjs`): the shell loads each by name, and a missing one fails quietly.
# Include the browser bundles for styled shots and sandboxed sidebar widgets.
cp apps/shell/dist/{main.js,shot-stage.js,widget-runtime.js,*.cjs} $WORK/app/dist/
[[ -f apps/shell/dist/haptics ]] && cp apps/shell/dist/haptics $WORK/app/dist/
[[ -f apps/shell/dist/bark-security-key ]] && cp apps/shell/dist/bark-security-key $WORK/app/dist/
[[ -f apps/shell/dist/floating-pip.node ]] && cp apps/shell/dist/floating-pip.node $WORK/app/dist/
[[ -f apps/shell/dist/embedded-webkit.node ]] && cp apps/shell/dist/embedded-webkit.node $WORK/app/dist/
cp -R apps/ui/dist $WORK/ui/dist
bun -e "
const shell = await Bun.file('apps/shell/package.json').json()
const keep = ['electron-chrome-extensions', 'electron-chrome-web-store']
await Bun.write('$WORK/app/package.json', JSON.stringify({
	name: 'kark', productName: 'Kark', version: '$VERSION', type: 'module', main: 'dist/main.js',
	dependencies: Object.fromEntries(keep.map((name) => [name, shell.dependencies[name]])),
}, null, 2))
console.log((await Bun.file(Bun.resolveSync('electron/package.json', '$ROOT/apps/shell')).json()).version)
" > $WORK/electron-version
(cd $WORK/app && npm install --omit=dev --ignore-scripts --no-audit --no-fund --silent)

# --- The command line tool -------------------------------------------------------------------------
mkdir -p $WORK/cli
bun build apps/cli/src/main.ts --compile --target=bun-darwin-$ARCH --outfile $WORK/cli/bark >/dev/null
if [[ -n $ADHOC ]]; then
	codesign --force --entitlements apps/cli/entitlements.plist -s - $WORK/cli/bark
else
	codesign --force --options runtime --timestamp --entitlements apps/cli/entitlements.plist -s "$IDENTITY" $WORK/cli/bark
fi

# --- Icon --------------------------------------------------------------------------------------------
mkdir -p $WORK/icon
if xcrun actool assets/brand/Bark.icon --compile $WORK/icon --app-icon Bark --platform macosx \
	--target-device mac --minimum-deployment-target 12.0 --enable-on-demand-resources NO \
	--development-region en --output-partial-info-plist $WORK/icon-info.plist >/dev/null 2>&1 \
	&& [[ -f $WORK/icon/Assets.car && -f $WORK/icon/Bark.icns ]]; then
	ICON_FILE=$WORK/icon/Bark.icns
	HAS_ASSETS_CAR=1
else
	step "actool unavailable: generating Kark.icns from assets/brand/app-icon.png"
	ICONSET=$WORK/icon/Kark.iconset
	mkdir -p $ICONSET
	for size in 16 32 128 256 512; do
		sips -z $size $size assets/brand/app-icon.png --out $ICONSET/icon_${size}x${size}.png >/dev/null
		double=$((size * 2))
		sips -z $double $double assets/brand/app-icon.png --out $ICONSET/icon_${size}x${size}@2x.png >/dev/null
	done
	iconutil -c icns $ICONSET -o $WORK/icon/Kark.icns
	ICON_FILE=$WORK/icon/Kark.icns
	HAS_ASSETS_CAR=
fi

EXTRA_RESOURCES=(--extra-resource=$WORK/ui --extra-resource=$WORK/cli/bark)
[[ -d apps/shell/dist/dock-icons ]] && EXTRA_RESOURCES+=(--extra-resource=apps/shell/dist/dock-icons)

# --- Package and sign ----------------------------------------------------------------------------
# The app goes into app.asar, but for what must be a real file: the haptics and USB security key helpers, which
# are spawned, and the Picture in Picture and WebKit addons, which are loaded as libraries.
# They stay beside it in app.asar.unpacked and are signed there with the rest. The fuses are flipped after packing
# and before signing, since flipping them changes the Electron binary the signature covers.
# castlabs' Electron (`45.5.0+wvcus`) is downloaded from their releases, named as Electron's are.
ELECTRON_VERSION=$(cat $WORK/electron-version)
step "Packaging Kark.app on Electron $ELECTRON_VERSION"
bunx @electron/packager@18.4.4 $WORK/app Kark \
	--platform=darwin --arch=$ARCH --electron-version=$ELECTRON_VERSION \
	--download.mirrorOptions.mirror=https://github.com/castlabs/electron-releases/releases/download/ \
	--out=$WORK/out --overwrite --no-prune --asar.unpack='{*.node,haptics,bark-security-key}' \
	--icon=$ICON_FILE "${EXTRA_RESOURCES[@]}" \
	--app-bundle-id=dev.kark.browser --app-version=$VERSION \
	--app-category-type=public.app-category.productivity \
	--protocol=http --protocol-name="Web site URL" \
	--protocol=https --protocol-name="Secure web site URL" >/dev/null
APP=$WORK/out/Kark-darwin-$ARCH/Kark.app
[[ -f $APP/Contents/Resources/app.asar && ! -e $APP/Contents/Resources/app ]] || { echo "Kark.app is not packed into app.asar" >&2; exit 1; }
plutil -extract ElectronAsarIntegrity xml1 -o /dev/null $APP/Contents/Info.plist || { echo "Info.plist carries no hash of app.asar" >&2; exit 1; }
plutil -replace NSLocalNetworkUsageDescription -string "Kark connects to apps and devices on your local network when you allow a site." $APP/Contents/Info.plist
if [[ -n $HAS_ASSETS_CAR ]]; then
	cp $WORK/icon/Assets.car $APP/Contents/Resources/
	plutil -replace CFBundleIconName -string Bark $APP/Contents/Info.plist
fi

step "Flipping Electron's fuses"
bun apps/shell/scripts/fuses.ts $APP

# VMP after the fuses, which change the framework EVS signs, and before Apple's signing, which seals it.
if [[ -n $VMP_SIGN ]]; then
	step "VMP-signing Kark.app with castlabs EVS"
	evs() { uvx --from castlabs-evs==1.3.3 "$@" }
	evs evs-account reauth --account-name "$EVS_ACCOUNT_NAME" --passwd "$EVS_PASSWD" >/dev/null
	evs evs-vmp sign-pkg $WORK/out/Kark-darwin-$ARCH
	evs evs-vmp verify-pkg $WORK/out/Kark-darwin-$ARCH
else
	step "Not VMP-signing (no EVS account): protected video will not play in this build"
fi

step "Signing Kark.app"
if [[ -n $ADHOC ]]; then
	codesign --force --deep -s - $APP
else
	for attempt in 1 2 3 4; do
		bunx --package @electron/osx-sign@1.3.3 electron-osx-sign $APP --identity="$IDENTITY" --platform=darwin \
			--version=${ELECTRON_VERSION%%+*} --ignore='Contents/Resources/bark$' >/dev/null && break
		[[ $attempt == 4 ]] && { echo "Signing Kark.app failed $attempt times" >&2; exit 1; }
		echo "Signing Kark.app failed (attempt $attempt), trying again in $((attempt * 30))s" >&2
		sleep $((attempt * 30))
	done
	HELPER="$APP/Contents/Frameworks/Kark Helper.app"
	codesign -d --entitlements :- "$HELPER" > $WORK/helper.plist 2>/dev/null
	/usr/libexec/PlistBuddy -c 'Set :com.apple.security.cs.disable-library-validation true' $WORK/helper.plist 2>/dev/null ||
		/usr/libexec/PlistBuddy -c 'Add :com.apple.security.cs.disable-library-validation bool true' $WORK/helper.plist
	codesign -d --entitlements :- $APP > $WORK/app.plist 2>/dev/null
	PROFILE=apps/shell/macos/Kark.provisionprofile
	if [[ -f $PROFILE ]]; then
		security cms -D -i $PROFILE > $WORK/profile.plist
		TEAM=$(plutil -extract TeamIdentifier.0 raw -o - $WORK/profile.plist)
		[[ $(plutil -extract 'Entitlements.com\.apple\.application-identifier' raw -o - $WORK/profile.plist) == $TEAM.dev.kark.browser ]] ||
			{ echo "$PROFILE is not for dev.kark.browser" >&2; exit 1; }
		[[ $(plutil -extract ExpirationDate raw -o - $WORK/profile.plist) > $(date -u +%Y-%m-%dT%H:%M:%SZ) ]] ||
			{ echo "$PROFILE has expired" >&2; exit 1; }
		cp $PROFILE $APP/Contents/embedded.provisionprofile
		plist() { /usr/libexec/PlistBuddy -c "$1" $WORK/app.plist }
		plist "Add :com.apple.application-identifier string $TEAM.dev.kark.browser"
		plist "Add :com.apple.developer.team-identifier string $TEAM"
		plist "Add :keychain-access-groups array"
		plist "Add :keychain-access-groups:0 string $TEAM.dev.kark.browser.webauthn"
	else
		step "No provisioning profile at $PROFILE: Touch ID will not sign in to sites in this build"
	fi
	codesign --force --options runtime --timestamp --entitlements $WORK/helper.plist -s "$IDENTITY" "$HELPER"
	codesign --force --options runtime --timestamp --entitlements $WORK/app.plist -s "$IDENTITY" $APP
	[[ $(codesign -d --entitlements - "$HELPER" 2>&1) == *disable-library-validation* ]] ||
		{ echo "Kark Helper.app cannot load the Widevine CDM" >&2; exit 1; }
	codesign --verify --deep --strict $APP
	[[ $(codesign -dv $APP 2>&1) == *'flags='*'(runtime)'* ]] || { echo "Kark.app is not signed with the hardened runtime" >&2; exit 1; }
fi

if [[ $ARCH == $(uname -m | sed 's/x86_64/x64/') ]] || arch -x86_64 /usr/bin/true 2>/dev/null; then
	[[ $($APP/Contents/Resources/bark --version) == "bark v$VERSION" ]] || { echo "the bundled cli does not run" >&2; exit 1; }
fi

# Copy the standalone Kark.app into release/ for immediate installation into /Applications.
rm -rf $ROOT/release/Kark.app
ditto $APP $ROOT/release/Kark.app

# --- Updates: the app, zipped, and its feed --------------------------------------------------------
UPDATE_ZIP=$ROOT/release/Kark-$VERSION-$ARCH.zip
UPDATE_FEED=$ROOT/release/$([[ $ARCH == arm64 ]] && echo RELEASES.json || echo RELEASES-$ARCH.json)
if [[ $DRY_RUN != --dry-run ]]; then
	step "Notarizing the app for updates (this takes a few minutes)"
	ditto -c -k --sequesterRsrc --keepParent $APP $WORK/Kark-notarize.zip
	notarize $WORK/Kark-notarize.zip
	xcrun stapler staple -q $APP
	xcrun stapler validate -q $APP
	spctl -a -t exec -v $APP
fi
step "Zipping the app and writing the update feed"
rm -f $UPDATE_ZIP
ditto -c -k --sequesterRsrc --keepParent $APP $UPDATE_ZIP
bun apps/shell/scripts/update-feed.ts write $VERSION $RELEASES_REPO $UPDATE_FEED "$NOTES_FILE" $ARCH

# --- Installer ------------------------------------------------------------------------------------
if [[ -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ]]; then
	step "Making the installer"
	apps/shell/scripts/dmg/make-dmg.sh $APP $DMG >/dev/null
	if [[ -z $ADHOC ]]; then
		codesign -s "$IDENTITY" --timestamp $DMG
	fi
	if [[ $DRY_RUN == --dry-run ]]; then
		step "Dry run: packed $ROOT/release/Kark.app, $UPDATE_ZIP and $DMG (not notarized)"
		exit 0
	fi
	step "Notarizing the installer (this takes a few minutes)"
	notarize $DMG
	xcrun stapler staple -q $DMG
	xcrun stapler validate -q $DMG
	spctl -a -t open --context context:primary-signature -v $DMG
	step "Packed $DMG, $UPDATE_ZIP and $UPDATE_FEED"
else
	step "Google Chrome not installed: skipping DMG background render. Packed $ROOT/release/Kark.app and $UPDATE_ZIP"
fi
